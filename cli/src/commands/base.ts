import * as fs from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';
import { spawnSync } from 'child_process';
import { Command } from 'commander';
import {
  BASE_DIR, BASE_DISK, BASE_MANIFEST, UNPACKED_DIR, KERNEL_FILES, SETUP_DIR,
  VM_USER, SSH_PORT_BASE, APP_PORT_BASE, OMARCHY_MANIFEST_URL, PINNED_IMAGE_MANIFEST,
  kernelFilesPresent, renderNodeAvailable, RENDER_NODE,
} from '../config.js';
import {
  inspectVm, killPid, startVm, waitForShutdown,
  qemuImgConvert, fileSize, formatBytes, removeMonitorSock, credentialPayload,
} from '../vm.js';
import { sshRun, sshInteractive, scpTo, waitForSsh, setSshKey } from '../ssh.js';
import { isJsonMode, jsonOk, jsonErr, info } from '../output.js';
import { basePidfile, baseMonitorSock, listAgents, readAgentJson, pidfilePath } from '../registry.js';

const BASE_SSH_PORT = SSH_PORT_BASE - 1;
const BASE_APP_PORT = APP_PORT_BASE - 1;
const BASE_KEY = path.join(BASE_DIR, 'id_ed25519');

interface OmarchyManifest {
  version: string;
  channel: string;
  omarchy_version: string;
  vm: { url: string; sha256: string; size: number; unpacked: string };
}

export function ensureBaseKey(): void {
  fs.mkdirSync(BASE_DIR, { recursive: true });
  if (!fs.existsSync(BASE_KEY)) {
    const r = spawnSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', 'base', '-f', BASE_KEY]);
    if (r.status !== 0) jsonErr('ssh-keygen failed while creating the base-image key.');
  }
  setSshKey(BASE_KEY);
}

function baseCredential(): string {
  ensureBaseKey();
  return credentialPayload(fs.readFileSync(`${BASE_KEY}.pub`, 'utf8'));
}

function sha256(file: string): string {
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(file, 'r');
  const buf = Buffer.alloc(1 << 20);
  let read = 0;
  while ((read = fs.readSync(fd, buf, 0, buf.length, null)) > 0) {
    hash.update(buf.subarray(0, read));
  }
  fs.closeSync(fd);
  return hash.digest('hex');
}

export interface FetchImageOptions {
  force?: boolean;
  manifest?: string;
  latest?: boolean;
}

/**
 * Pull the expected hashes for the kernel files out of an unpacked/SHA256SUMS.
 *
 * The format is `sha256  name` per line, with `*` allowed before the filename.
 * Only the names we are about to boot are returned; anything the file mentions
 * that we do not use is ignored, and a kernel file with no entry is reported so
 * the caller can refuse rather than boot something unverified.
 */
export function sumsFor(sumsText: string, files: readonly string[]): { found: Record<string, string>; missing: string[] } {
  const table: Record<string, string> = {};
  for (const line of sumsText.split('\n')) {
    const m = line.trim().match(/^([0-9a-f]{64})\s+\*?(.+)$/i);
    if (m) table[path.basename(m[2])] = m[1].toLowerCase();
  }
  const found: Record<string, string> = {};
  const missing: string[] = [];
  for (const f of files) {
    if (table[f]) found[f] = table[f];
    else missing.push(f);
  }
  return { found, missing };
}

/**
 * Download the guest image and its kernel files.
 *
 * Exported because `build` calls it: a fresh clone has no image, and making the
 * user discover a separate `base fetch` step before the first build is a paper
 * cut that the install path should not have.
 */
export function fetchBaseImage(opts: FetchImageOptions = {}): void {
  // Pinned by default: the guest image a build produces must be a decision,
  // not whatever the channel happened to publish that morning.
  let source: string;
  if (opts.manifest) source = opts.manifest;
  else if (opts.latest) source = OMARCHY_MANIFEST_URL;
  else source = PINNED_IMAGE_MANIFEST;

  const raw = /^https?:/.test(source)
    ? spawnSync('curl', ['-fsSL', source], { encoding: 'utf8' }).stdout
    : fs.readFileSync(source, 'utf8');
  const manifest = JSON.parse(raw || '{}') as OmarchyManifest;
  if (!manifest.vm?.url || !manifest.vm?.sha256) {
    jsonErr(`Could not read a VM image from ${source}`);
  }

  fs.mkdirSync(BASE_DIR, { recursive: true });
  fs.mkdirSync(UNPACKED_DIR, { recursive: true });

  const haveImage = fs.existsSync(BASE_DISK) && !opts.force;
  if (haveImage) {
    info(`Image already present: ${BASE_DISK}`);
  } else {
    const part = `${BASE_DISK}.part`;
    info(`Downloading Omarchy ${manifest.version} (${formatBytes(manifest.vm.size)})...`);
    const dl = spawnSync('curl', ['-fL', '--retry', '3', '-o', part, manifest.vm.url], { stdio: 'inherit' });
    if (dl.status !== 0) jsonErr(`Download failed: ${manifest.vm.url}`);

    info('  Verifying sha256...');
    const actual = sha256(part);
    if (actual !== manifest.vm.sha256) {
      fs.rmSync(part, { force: true });
      jsonErr(`Checksum mismatch\n  expected ${manifest.vm.sha256}\n  actual   ${actual}`);
    }
    fs.renameSync(part, BASE_DISK);
  }

  for (const file of [...KERNEL_FILES, 'SHA256SUMS']) {
    const dest = path.join(UNPACKED_DIR, file);
    if (fs.existsSync(dest) && !opts.force) continue;
    const dl = spawnSync('curl', ['-fsSL', '-o', dest, `${manifest.vm.unpacked}${file}`], { stdio: 'inherit' });
    if (dl.status !== 0) jsonErr(`Failed to fetch unpacked/${file}`);
  }
  if (!kernelFilesPresent(UNPACKED_DIR)) {
    jsonErr(`Kernel files incomplete in ${UNPACKED_DIR} (need ${KERNEL_FILES.join(', ')})`);
  }

  // Verify what will actually be booted, every time — including files left over
  // from an earlier run. The qcow2 is checked against the pin; the kernel was
  // not, so a stale or mismatched vmlinuz beside a current disk would boot a
  // release nobody chose. A mismatch is re-fetched once, then refused.
  const sumsPath = path.join(UNPACKED_DIR, 'SHA256SUMS');
  const { found, missing } = sumsFor(fs.readFileSync(sumsPath, 'utf8'), KERNEL_FILES);
  if (missing.length) jsonErr(`SHA256SUMS has no entry for: ${missing.join(', ')}`);
  for (const file of KERNEL_FILES) {
    const dest = path.join(UNPACKED_DIR, file);
    const want = found[file];
    if (sha256(dest) === want) continue;
    info(`  ${file} does not match SHA256SUMS; re-downloading`);
    const dl = spawnSync('curl', ['-fsSL', '-o', dest, `${manifest.vm.unpacked}${file}`], { stdio: 'inherit' });
    if (dl.status !== 0) jsonErr(`Failed to re-fetch unpacked/${file}`);
    const actual = sha256(dest);
    if (actual !== want) {
      jsonErr(`Checksum mismatch for ${file}\n  expected ${want}\n  actual   ${actual}`);
    }
  }

  const record = {
    version: manifest.version,
    channel: manifest.channel,
    omarchy_version: manifest.omarchy_version,
    image_url: manifest.vm.url,
    image_sha256: manifest.vm.sha256,
    image_bytes: fileSize(BASE_DISK),
    fetched_at: new Date().toISOString(),
  };
  fs.writeFileSync(BASE_MANIFEST, JSON.stringify(record, null, 2) + '\n');

  if (isJsonMode()) {
    jsonOk({ ...record, image: BASE_DISK, unpacked: UNPACKED_DIR });
  } else {
    info(`Ready: ${BASE_DISK} (${formatBytes(record.image_bytes)})`);
    info(`Kernel: ${UNPACKED_DIR}`);
  }
}

/**
 * Apply master/setup/provision.sh to the base image.
 *
 * Exported because `build` calls it. A fresh clone has Omarchy's published
 * image, which knows nothing about this fork: no wayvnc, no harness, no key
 * repeat, tiled windows, and an updater that will happily roll the guest
 * forward. Every one of those is a provisioning step, so provisioning has to be
 * part of the install path rather than a command the reader has to discover.
 */
export function provisionBaseImage(): void {
  ensureBaseKey();
  info('=== Provisioning base image ===');
  if (!waitForSsh(BASE_SSH_PORT, VM_USER, 60, 3)) {
    jsonErr('SSH not reachable. Is the base image running? Try: fauxmarchy image load');
  }
  info('  Copying provisioning files...');
  scpTo(BASE_SSH_PORT, VM_USER, path.join(SETUP_DIR, 'provision.sh'), '/tmp/provision.sh');
  for (const f of ['a11y-harvest.py', 'a11y-action.py', 'a11y-window.py', 'a11y-tree.py', 'curl-wrapper.sh']) {
    scpTo(BASE_SSH_PORT, VM_USER, path.join(SETUP_DIR, f), `/tmp/${f}`);
  }
  // Guest-side scripts live in their own directory. provisioning installs
  // them by name, so a missing upload is a missing feature in the image —
  // stage the whole directory rather than a hand-kept list.
  const guestDir = path.join(SETUP_DIR, 'guest');
  for (const f of fs.readdirSync(guestDir)) {
    if (f.startsWith('.')) continue;
    scpTo(BASE_SSH_PORT, VM_USER, path.join(guestDir, f), `/tmp/guest-${f}`);
  }
  const run = sshRun(BASE_SSH_PORT, VM_USER,
    'chmod +x /tmp/provision.sh && sudo /tmp/provision.sh', { silent: true });
  if (!run.ok) {
    process.stderr.write(run.output);
    jsonErr('Provisioning failed (see output above).');
  }
  if (isJsonMode()) jsonOk({ ok: true });
  else info('Provisioning complete.');
}

export function registerBaseCommand(program: Command): Command {
  const base = program.command('image').alias('base').description('Image management');

  // Downloading the published preinstalled qcow2 replaces upstream's
  // "boot an ISO and click through the installer in VNC" step entirely.
  base
    .command('fetch')
    .description('Download the pinned Omarchy guest image and its kernel')
    .option('--force', 'Re-download even if the image is present')
    .option('--manifest <path|url>', 'Override the image manifest (pinned file by default)')
    .option('--latest', 'Follow the channel instead of the pinned version')
    .action((opts: FetchImageOptions) => fetchBaseImage(opts));

  base
    .command('load')
    .alias('up')
    .description('Start the base image for provisioning')
    .option('--graphics <mode>', 'gl | vnc | none', 'gl')
    .action((opts: { graphics: 'gl' | 'vnc' | 'none' }) => {
      ensureBaseKey();
      if (!fs.existsSync(BASE_DISK)) jsonErr("No base image. Run 'fauxmarchy image fetch' first.");
      if (!kernelFilesPresent()) jsonErr(`Kernel files missing in ${UNPACKED_DIR}.`);
      if (opts.graphics === 'gl' && !renderNodeAvailable()) {
        jsonErr(`no render node at ${RENDER_NODE}; Hyprland needs virgl. Use --graphics vnc only if you know the guest is fine without a desktop.`);
      }
      info(`=== Starting base image (SSH :${BASE_SSH_PORT}) ===`);
      // Overlays take a read lock on the backing file, so QEMU refuses a
      // writable base image while any agent is up. Say which ones.
      const unresolved = listAgents().filter((n) => {
        const agent = readAgentJson(n);
        return inspectVm({ pidFile: pidfilePath(n), disk: agent.disk }).state === 'unknown';
      });
      if (unresolved.length > 0) {
        jsonErr(`Cannot start the base image while agent state is unresolved: ${unresolved.join(', ')}`);
      }
      const running = listAgents().filter((n) => {
        const agent = readAgentJson(n);
        return inspectVm({ pidFile: pidfilePath(n), disk: agent.disk }).state === 'running';
      });
      if (running.length > 0) {
        jsonErr(`Stop these agents first, their overlays lock the base image: ${running.join(', ')}`);
      }
      if (!startVm({
        disk: BASE_DISK,
        sshPort: BASE_SSH_PORT,
        appPort: BASE_APP_PORT,
        pidFile: basePidfile(),
        monitorSock: baseMonitorSock(),
        credential: baseCredential(),
        graphics: opts.graphics,
      })) {
        jsonErr('Could not start the base image.');
      }
    });

  base
    .command('ssh [cmd...]')
    .description('SSH into the base image')
    .action((cmd: string[]) => {
      ensureBaseKey();
      if (cmd.length > 0) sshInteractive(BASE_SSH_PORT, VM_USER, cmd.join(' '));
      else sshInteractive(BASE_SSH_PORT, VM_USER);
    });

  base
    .command('provision')
    .description('Run master/setup/provision.sh on the base image (Omarchy)')
    .action(() => provisionBaseImage());

  base
    .command('compact')
    .description('Shrink the base image (fstrim + qcow2 recompress)')
    .action(() => {
      ensureBaseKey();
      const pf = basePidfile();
      const sock = baseMonitorSock();
      const before = fileSize(BASE_DISK);
      const vm = inspectVm({ pidFile: pf, disk: BASE_DISK, monitorSock: sock });
      if (vm.state === 'unknown') jsonErr(`Cannot compact the base image safely: ${vm.detail}`);

      if (vm.state === 'running') {
        info('=== Zeroing free space inside the guest ===');
        sshRun(BASE_SSH_PORT, VM_USER,
          'sudo fstrim -av 2>/dev/null || (sudo dd if=/dev/zero of=/tmp/zero bs=1M 2>/dev/null; sudo rm -f /tmp/zero)',
          { silent: true });
        info('  Shutting down...');
        if (!waitForShutdown(pf, sock, BASE_SSH_PORT)) {
          jsonErr('Could not verify base-image shutdown; refusing to compact its disk.');
        }
      } else {
        info('Base image is not running — compacting offline.');
      }

      const tmp = `${BASE_DISK}.tmp`;
      qemuImgConvert(BASE_DISK, tmp);
      fs.renameSync(tmp, BASE_DISK);

      const after = fileSize(BASE_DISK);
      if (isJsonMode()) jsonOk({ before_bytes: before, after_bytes: after });
      else {
        info(`  Before: ${formatBytes(before)}`);
        info(`  After:  ${formatBytes(after)}`);
      }
    });

  base
    .command('unload')
    .alias('down')
    .description('Shut down the base image gracefully')
    .action(() => {
      ensureBaseKey();
      const pf = basePidfile();
      const vm = inspectVm({ pidFile: pf, disk: BASE_DISK, monitorSock: baseMonitorSock() });
      if (vm.state === 'unknown') {
        jsonErr(`Cannot shut down the base image safely: ${vm.detail}`);
      }
      if (vm.state !== 'running') {
        info('Base image is not running.');
        if (vm.stalePidfile) fs.rmSync(pf, { force: true });
        removeMonitorSock(baseMonitorSock());
        return;
      }
      if (!waitForShutdown(pf, baseMonitorSock(), BASE_SSH_PORT)) {
        jsonErr('Could not verify base-image shutdown; tracking metadata was retained.');
      }
    });

  base
    .command('kill')
    .description('Force-kill the base image')
    .action(() => {
      const pf = basePidfile();
      const vm = inspectVm({ pidFile: pf, disk: BASE_DISK, monitorSock: baseMonitorSock() });
      if (vm.state === 'unknown') {
        jsonErr(`Cannot kill the base image safely: ${vm.detail}`);
      }
      if (vm.state !== 'running') {
        info('Base image is not running.');
        if (vm.stalePidfile) fs.rmSync(pf, { force: true });
        removeMonitorSock(baseMonitorSock());
        return;
      }
      if (!killPid(pf, BASE_DISK, baseMonitorSock())) {
        jsonErr('Could not verify base-image termination; pidfile and monitor socket were retained.');
      }
      removeMonitorSock(baseMonitorSock());
      info('Base image killed.');
    });

  base
    .command('status')
    .description('Base image state and provenance')
    .action(() => {
      const pf = basePidfile();
      const vm = inspectVm({ pidFile: pf, disk: BASE_DISK, monitorSock: baseMonitorSock() });
      const running = vm.state === 'running';
      const pid = running ? vm.pid : undefined;
      let manifest: unknown = null;
      try {
        manifest = JSON.parse(fs.readFileSync(BASE_MANIFEST, 'utf8'));
      } catch { /* no manifest yet */ }

      if (isJsonMode()) {
        jsonOk({
          status: vm.state, pid,
          ...(vm.state === 'unknown' ? { lifecycle: vm.detail, disk_lock: vm.diskLock } : {}),
          manifest,
        });
        return;
      }
      info(`Base image: ${running ? `running (pid ${pid})` : vm.state === 'unknown' ? `state unresolved (${vm.detail})` : 'stopped'}`);
      if (manifest) {
        const m = manifest as { version?: string; omarchy_version?: string; image_bytes?: number };
        info(`  Omarchy ${m.version} (${m.omarchy_version}), ${formatBytes(m.image_bytes ?? 0)}`);
      } else {
        info('  No manifest — run: fauxmarchy image fetch');
      }
    });

  return base;
}
