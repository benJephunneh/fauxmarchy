import * as fs from 'fs';
import * as path from 'path';
import { spawnSync } from 'child_process';
import { Command } from 'commander';
import { VM_USER, SETUP_DIR, SERVICE_DIR, BASE_DISK, BASE_DIR, RENDER_NODE, renderNodeAvailable, ROOT } from '../config.js';
import {
  agentExists, readAgentJson, agentEnvPath, agentKeyPath, baseSignature,
  pidfilePath, monitorSockPath, updateAgentJson,
} from '../registry.js';
import { mailKeySource, isPlausibleKey, installMailKeyCommand } from '../mailkey.js';
import { vaultTokenSource, isPlausibleToken, installVaultTokenCommand } from '../vaultkey.js';
import {
  isRunning, readPid, inspectVm, killPid, startVm, waitForShutdown,
  qemuImgConvert, fileSize, formatBytes, removeMonitorSock, credentialPayload,
} from '../vm.js';
import { sshRun, sshInteractive, scpTo, waitForSsh, setSshKey } from '../ssh.js';
import { isJsonMode, jsonOk, jsonErr, info } from '../output.js';
import { imageSize, homeUsed, usedPercent, gib, parseSize } from '../volume.js';
import type { Graphics } from '../vm.js';

// ── Shared helpers ───────────────────────────────────────────────────────────

/** Point the ssh helpers at this agent's key before any remote call. */
function useAgentKey(name: string): void {
  setSshKey(agentKeyPath(name));
}

function syncAgentEnv(name: string): boolean {
  const envFile = agentEnvPath(name);
  if (!fs.existsSync(envFile)) return true;

  const { ssh_port } = readAgentJson(name);
  if (!waitForSsh(ssh_port, VM_USER, 30, 2)) {
    if (!isJsonMode()) process.stderr.write(`  Warning: could not reach '${name}' to sync agent .env\n`);
    return false;
  }
  return scpTo(ssh_port, VM_USER, envFile, '/home/omarchy/agent.env', { silent: true });
}

/**
 * Put the mail credential where a running guest reads it: tmpfs, injected from the
 * host at every start.
 *
 * This is deliberately not a provisioning or bake step. A rebake replaces the
 * system disk, a recreate replaces it too, and anything stored in either is gone;
 * a key left in /etc is also, quietly, a secret inside a disk image. Injecting at
 * boot makes rebuild-survival a property of the start path rather than of where
 * the file happens to sit.
 */
/**
 * The broker token, same route as the mail key: host-owned, injected into tmpfs at
 * every start. Without it the guest can ask the broker nothing, which is the safe
 * failure — the agent gets one clear sentence instead of a credential.
 */
function injectVaultToken(name: string): void {
  const source = vaultTokenSource();
  if (!source) {
    if (!isJsonMode()) {
      process.stderr.write(
        '  Vault: no broker token on this host (set FX_VAULT_TOKEN or place ~/.config/fauxmarchy/vault.token).\n' +
        '         vault_use will report that it cannot ask for approval.\n',
      );
    }
    return;
  }

  let text: string;
  try {
    text = fs.readFileSync(source, 'utf8').trim();
  } catch (err) {
    if (!isJsonMode()) process.stderr.write(`  Vault: could not read ${source} (${(err as Error).message}).\n`);
    return;
  }
  if (!isPlausibleToken(text)) {
    if (!isJsonMode()) {
      process.stderr.write(`  Vault: ${source} does not look like one token (truncated, multi-line or pasted text); leaving the guest unchanged.\n`);
    }
    return;
  }

  const { ssh_port } = readAgentJson(name);
  const result = sshRun(ssh_port, VM_USER, installVaultTokenCommand(), { silent: true, input: text + '\n' });
  if (!result.ok && !isJsonMode()) {
    process.stderr.write(`  Vault: could not install the broker token in the guest (${(result.output || 'ssh failed').trim()}).\n`);
  } else if (result.ok && !isJsonMode()) {
    process.stdout.write('  Vault: broker token installed in the guest.\n');
  }
}

function injectMailKey(name: string): void {
  const source = mailKeySource();
  if (!source) {
    if (!isJsonMode()) {
      process.stderr.write(
        '  Mail: no credential on this host (set FAUXMARCHY_AGENTMAIL_KEY or place ~/.agentmail.key).\n' +
        '        The inbox watcher will report that it cannot read its configuration.\n',
      );
    }
    return;
  }

  let text: string;
  try {
    text = fs.readFileSync(source, 'utf8').trim();
  } catch (err) {
    if (!isJsonMode()) process.stderr.write(`  Mail: could not read ${source} (${(err as Error).message}).\n`);
    return;
  }
  if (!isPlausibleKey(text)) {
    // Name the shape, never the contents: a console transcript pasted instead of a
    // key is the common mistake, and it fails as "invalid key" 2,000 km away.
    if (!isJsonMode()) {
      process.stderr.write(`  Mail: ${source} does not look like one API key (truncated, multi-line or pasted text); leaving the guest unchanged.\n`);
    }
    return;
  }

  const { ssh_port } = readAgentJson(name);
  const result = sshRun(ssh_port, VM_USER, installMailKeyCommand(), { silent: true, input: text + '\n' });
  if (!result.ok && !isJsonMode()) {
    process.stderr.write(`  Mail: could not install the credential in '${name}': ${result.output.trim()}\n`);
  }
}

function restartServiceInVm(name: string): void {
  const { ssh_port } = readAgentJson(name);
  sshRun(ssh_port, VM_USER, 'sudo systemctl restart open-computer', { silent: true });
}

/** Deploy the checked-out state tool using the same path used by `build`. */
export function syncStateTool(name: string): boolean {
  const { ssh_port } = readAgentJson(name);
  const source = path.join(SERVICE_DIR, 'state', 'oc-state.js');
  if (!fs.existsSync(source)) return false;
  if (!scpTo(ssh_port, VM_USER, source, '/tmp/oc-state.js', { silent: true })) return false;
  return sshRun(
    ssh_port,
    VM_USER,
    'sudo install -m755 /tmp/oc-state.js /opt/open-computer/oc-state.js && sudo ln -sfn /opt/open-computer/oc-state.js /usr/local/bin/oc-state',
    { silent: true },
  ).ok;
}

export function execUpCommand(name: string, opts: { dev?: boolean; graphics?: Graphics } = {}): boolean {
  if (!agentExists(name)) jsonErr(`Agent '${name}' not found.`);
  useAgentKey(name);

  const agent = readAgentJson(name);

  // A system disk is an overlay on base.qcow2, and a bake rewrites that file. QEMU
  // records no parent UUID here, so nothing notices at open time: the guest spins
  // at 100% CPU with sshd's port open and never sends a banner. Say so instead, and
  // say how to fix it without losing what is on the home volume.
  const signature = baseSignature();
  if (agent.base_id && signature && agent.base_id !== signature) {
    const keep = `${BASE_DIR}/${name}-home.qcow2`;
    jsonErr(
      `Agent '${name}' was created against a different base image, and the base was rebuilt since.\n` +
      'Its system disk is an overlay of the old image, so it cannot boot against the new one.\n' +
      `Its home volume is unaffected. Rebuild the system disk around it:\n` +
      `  fauxmarchy destroy ${name} --keep-home ${keep}\n` +
      `  fauxmarchy create ${name} --home ${keep}`,
    );
  }
  const { disk, ssh_port, vnc_display, app_port } = agent;
  // Agents created before the split have no home volume; attaching nothing is
  // correct for them, and their /home stays on the system disk.
  const homeDisk = agent.home_disk && fs.existsSync(agent.home_disk) ? agent.home_disk : undefined;
  const current = inspectVm({ pidFile: pidfilePath(name), disk: agent.disk, monitorSock: monitorSockPath(name) });
  if (current.state === 'unknown') jsonErr(`Cannot load '${name}' safely: ${current.detail}`);
  if (current.state === 'running' && !agent.graphics) {
    jsonErr(`The graphics mode for legacy agent '${name}' is not recorded. Unload it, then load with --graphics gl, vnc, or none.`);
  }
  if (current.state === 'running' && opts.graphics && agent.graphics !== opts.graphics) {
    jsonErr('Cannot change the graphics mode of a loaded instance. A change requires unloading and loading the instance again.');
  }
  const graphics: Graphics = opts.graphics ?? agent.graphics ?? 'gl';

  if (graphics === 'gl' && !renderNodeAvailable()) {
    jsonErr(
      `No render node at ${RENDER_NODE}, so a Hyprland guest would scan out black.\n` +
      `Install a GPU driver with a render node, or pass --graphics vnc.`,
    );
  }
  if (!fs.existsSync(BASE_DISK)) jsonErr("Base image missing. Run 'fauxmarchy image fetch'.");

  const pubkey = fs.readFileSync(`${agentKeyPath(name)}.pub`, 'utf8');
  const ok = startVm({
    disk,
    homeDisk,
    sshPort: ssh_port,
    appPort: app_port,
    pidFile: pidfilePath(name),
    monitorSock: monitorSockPath(name),
    credential: credentialPayload(pubkey),
    graphics,
    vncDisplay: vnc_display,
    dev: opts.dev ?? false,
  });

  if (ok) {
    // The guest's first boot can restart sshd after it has already accepted a
    // connection, so a single attempt races. Wait for a real session before
    // reporting the agent as up.
    if (!waitForSsh(ssh_port, VM_USER, 90, 1) && !isJsonMode()) {
      process.stderr.write(`  Warning: '${name}' booted but SSH is not answering yet.\n`);
    }
  }

  if (ok) injectMailKey(name);
  if (ok) injectVaultToken(name);

  if (ok && fs.existsSync(agentEnvPath(name))) {
    syncAgentEnv(name);
    restartServiceInVm(name);
  }

  // Only record a preference after the VM has started successfully. A failed
  // load must not turn an unverified request into persistent instance state.
  if (ok && agent.graphics !== graphics) updateAgentJson(name, { graphics });

  return ok;
}

/** Gracefully unload an agent and verify that the disk is no longer running. */
export function unloadAgent(name: string): boolean {
  if (!agentExists(name)) jsonErr(`Agent '${name}' not found.`);
  useAgentKey(name);
  const pf = pidfilePath(name);
  const agent = readAgentJson(name);
  const status = inspectVm({ pidFile: pf, disk: agent.disk, monitorSock: monitorSockPath(name) });
  if (status.state !== 'running') {
    if (status.state === 'unknown') jsonErr(`Cannot unload '${name}' safely: ${status.detail}`);
    if (status.stalePidfile) fs.rmSync(pf, { force: true });
    removeMonitorSock(monitorSockPath(name));
    return false;
  }
  if (!waitForShutdown(pf, monitorSockPath(name), agent.ssh_port)) {
    jsonErr(`Could not verify shutdown of '${name}'; tracking metadata was retained.`);
  }
  return true;
}

// ── Command registrations ────────────────────────────────────────────────────

export function registerControlCommands(program: Command): void {
  program
    .command('load <name>')
    .description('Load an existing instance without opening its desktop')
    .option('--dev', 'Mount services/ via 9p (dev mode)')
    .option('-g, --graphics <mode>', 'gl | vnc | none')
    .action((name: string, opts: { dev?: boolean; graphics?: Graphics }) => {
      if (!agentExists(name)) jsonErr(`Agent '${name}' not found.`);
      const agent = readAgentJson(name);
      if (opts.graphics && !['gl', 'vnc', 'none'].includes(opts.graphics)) jsonErr(`Unknown graphics mode '${opts.graphics}'. Choose gl, vnc or none.`);
      const saved = agent.graphics;
      const status = inspectVm({ pidFile: pidfilePath(name), disk: agent.disk, monitorSock: monitorSockPath(name) });
      if (status.state === 'unknown') jsonErr(`Cannot load '${name}' safely: ${status.detail}`);
      if (status.state === 'running') {
        if (!saved) {
          jsonErr(`The graphics mode for legacy agent '${name}' is not recorded. Unload it, then load with --graphics gl, vnc, or none.`);
        }
        if (opts.graphics && opts.graphics !== saved) {
          jsonErr('Cannot change the graphics mode of a loaded instance. A change requires unloading and loading the instance again.');
        }
        if (isJsonMode()) jsonOk({ name, loaded: true, graphics: saved, unchanged: true });
        else info(`'${name}' is already loaded (${saved}); no change made.`);
        return;
      }
      const graphics = opts.graphics ?? saved ?? 'gl';
      if (!execUpCommand(name, { dev: opts.dev ?? false, graphics })) jsonErr(`Could not load '${name}'.`);
      if (isJsonMode()) jsonOk({ name, loaded: true, graphics });
      else info(`Loaded '${name}' using ${graphics}.`);
    });

  program
    .command('open <name>')
    .description("Open an agent's desktop — its own window by default, a browser tab with --browser")
    .option('--browser', 'Open in the default browser instead of a Fauxmarchy window')
    .action((name: string, opts: { browser?: boolean }) => {
      if (!agentExists(name)) jsonErr(`Agent '${name}' not found.`);
      const agent = readAgentJson(name);
      const url = `http://localhost:${agent.app_port}`;

      // The window waits for the service before rendering, so a cold agent is
      // started first rather than left looking at a blank page.
      if (!isRunning(pidfilePath(name))) {
        if (!isJsonMode()) info(`Agent '${name}' is stopped — starting it first.`);
        if (!execUpCommand(name, { dev: false })) {
          jsonErr(`Could not start '${name}'.`);
        }
      }

      if (opts.browser) {
        const opener = process.platform === 'darwin' ? 'open' : 'xdg-open';
        const result = spawnSync(opener, [url], { stdio: 'ignore' });
        if (result.error) jsonErr(`Could not open a browser: ${result.error.message}`);
        if (isJsonMode()) jsonOk({ name, url, surface: 'browser' });
        else info(`Opened ${url} in the browser.`);
        return;
      }

      // Chromium app mode: no tabs, no address bar, its own WM_CLASS and a
      // private profile, so it does not disturb the everyday browser.
      const windowed = spawnSync(`${ROOT}/scripts/window.sh`, [name], { stdio: 'ignore' });
      if (windowed.status !== 0) {
        jsonErr(`scripts/window.sh failed. Open ${url} yourself, or use --browser.`);
      }
      if (isJsonMode()) jsonOk({ name, url, surface: 'window' });
      else info(`Opened '${name}' in its own window (${url}).`);
    });

  program
    .command('usage <name>')
    .description('Home volume capacity, used space and percentage')
    .action((name: string) => {
      if (!agentExists(name)) jsonErr(`Agent '${name}' not found.`);
      useAgentKey(name);
      const agent = readAgentJson(name);
      if (!agent.home_disk) jsonErr(`Agent '${name}' has no separate home volume.`);
      const capacity = imageSize(agent.home_disk);
      const used = isRunning(pidfilePath(name)) ? homeUsed(agent.ssh_port, VM_USER) : null;
      const percent = usedPercent(used, capacity);
      if (isJsonMode()) {
        jsonOk({ name, capacity, used, percent });
        return;
      }
      const cap = capacity === null ? 'unknown' : `${gib(capacity)} GiB`;
      if (used === null) {
        const state = isRunning(pidfilePath(name)) ? 'running, but the guest did not answer' : 'not running';
        info(`${name}: ${cap} capacity (${state} — no usage to report)`);
        return;
      }
      info(`${name}: ${gib(used)} / ${cap} used (${percent}%)`);
    });

  program
    .command('resize <name> <spec>')
    .description('Change an agent home volume size — grow only (+1G, +4G, 24G)')
    .action((name: string, spec: string) => {
      if (!agentExists(name)) jsonErr(`Agent '${name}' not found.`);
      useAgentKey(name);
      const agent = readAgentJson(name);
      const home = agent.home_disk;
      if (!home) jsonErr(`Agent '${name}' has no separate home volume to resize.`);
      const current = imageSize(home);
      if (current === null) jsonErr(`Could not read the size of ${home}.`);

      let target: number;
      try {
        target = parseSize(spec, current);
      } catch (error) {
        jsonErr(error instanceof Error ? error.message : String(error));
      }

      if (target === current) {
        if (isJsonMode()) jsonOk({ name, capacity: target });
        else info(`'${name}' is already ${gib(target)} GiB.`);
        return;
      }
      if (target < current) {
        // ext4 cannot shrink while mounted, and this volume is /home while the
        // agent runs. Offline shrinking means qemu-nbd + fsck + resize2fs with
        // root on the host; that is a deliberate operation, not a bar button.
        jsonErr(
          `Refusing to shrink '${name}' from ${gib(current)} to ${gib(target)} GiB.\n` +
            'ext4 can only shrink while the filesystem is unmounted. Growing is supported online.',
        );
      }

      const vm = inspectVm({
        pidFile: pidfilePath(name), disk: agent.disk, monitorSock: monitorSockPath(name),
      });
      if (vm.state === 'unknown') {
        jsonErr(`Cannot resize '${name}' safely: ${vm.detail}`);
      }
      const running = vm.state === 'running';
      if (running) {
        // Hot growth: QEMU's monitor resizes the block device in place, then the
        // guest grows ext4 online. No reboot, no downtime.
        // HMP's size parser mis-reads a bare byte count at this magnitude
        // ("Failed to grow the L1 table: File too large"); the `B` suffix passes
        // the same number through intact.
        const resized = spawnSync('socat', ['-', `UNIX-CONNECT:${monitorSockPath(name)}`], {
          input: `block_resize d1 ${target}B\n`,
          encoding: 'utf8',
        });
        // HMP echoes the command character by character, so "did it work" is
        // judged by the image itself, not by a success line that may not exist.
        const noise = `${resized.stdout ?? ''}${resized.stderr ?? ''}`.replace(/\r/g, '');
        const failure = noise.split('\n').find((line) => /Error:/i.test(line));
        if (resized.status !== 0 || failure !== undefined) {
          jsonErr(`block_resize failed: ${(failure ?? noise.trim()).slice(0, 200)}`);
        }
        if (imageSize(home) !== target) {
          jsonErr(`block_resize reported no error, but ${home} is still ${gib(imageSize(home) ?? 0)} GiB.`);
        }
      } else {
        const grown = spawnSync('qemu-img', ['resize', home, String(target)], { encoding: 'utf8' });
        if (grown.status !== 0) jsonErr(`qemu-img resize failed: ${grown.stderr.trim().slice(0, 200)}`);
      }

      // Either way the filesystem has to learn the device got bigger.
      if (!running) {
        if (!execUpCommand(name, { dev: false, graphics: agent.graphics })) jsonErr(`Resized the image but could not start '${name}'.`);
      }
      const { ok, output } = sshRun(agent.ssh_port, VM_USER, 'sudo -n resize2fs /dev/disk/by-label/oc-home', { silent: true });
      if (!ok) jsonErr(`resize2fs failed: ${String(output).trim().slice(0, 200)}`);

      const used = homeUsed(agent.ssh_port, VM_USER);
      if (isJsonMode()) {
        jsonOk({ name, capacity: target, used, percent: usedPercent(used, target) });
        return;
      }
      info(`'${name}' home volume is now ${gib(target)} GiB${used === null ? '' : ` (${gib(used)} GiB used)`}.`);
    });

  program
    .command('up <name>', { hidden: true })
    .description('Legacy alias for load')
    .option('--dev', 'Mount services/ via 9p (dev mode)')
    .option('-g, --graphics <mode>', 'gl | vnc | none')
    .action((name: string, opts: { dev?: boolean; graphics?: Graphics }) => {
      if (!agentExists(name)) jsonErr(`Agent '${name}' not found.`);
      useAgentKey(name);
      const agent = readAgentJson(name);
      const graphics: Graphics | undefined = opts.graphics;

      const current = inspectVm({ pidFile: pidfilePath(name), disk: agent.disk, monitorSock: monitorSockPath(name) });
      if (current.state === 'unknown') jsonErr(`Cannot load '${name}' safely: ${current.detail}`);
      if (current.state === 'running') {
        if (!agent.graphics) jsonErr(`The graphics mode for legacy agent '${name}' is not recorded. Unload it, then load with --graphics gl, vnc, or none.`);
        if (graphics && graphics !== agent.graphics) jsonErr('Cannot change the graphics mode of a loaded instance. A change requires unloading and loading the instance again.');
        if (isJsonMode()) {
          jsonOk({
            name, ssh_port: agent.ssh_port, app_port: agent.app_port,
            desktop_url: `http://localhost:${agent.app_port}`,
            dev: opts.dev ?? false, graphics: agent.graphics, loaded: true, unchanged: true,
          });
        } else {
          info(`'${name}' is already loaded (${agent.graphics}); no change made.`);
        }
        return;
      }

      if (!isJsonMode()) {
        info(`=== Starting '${name}' [${opts.dev ? 'dev' : 'prod'}/${graphics ?? agent.graphics ?? 'unspecified'}] ` +
          `(SSH :${agent.ssh_port}, Desktop http://localhost:${agent.app_port}) ===`);
      }

      const ok = execUpCommand(name, { dev: opts.dev ?? false, graphics });

      if (!ok) {
        jsonErr(`Could not start '${name}'.`);
      } else if (isJsonMode()) {
        const pid = readPid(pidfilePath(name));
        jsonOk({
          name, ssh_port: agent.ssh_port, app_port: agent.app_port,
          desktop_url: `http://localhost:${agent.app_port}`,
          dev: opts.dev ?? false, graphics: graphics ?? agent.graphics ?? null,
          ...(pid !== null ? { pid } : {}),
        });
      } else if (!ok) {
        process.exit(1);
      }
    });

  program
    .command('unload <name>')
    .description('Gracefully unload an instance while preserving its data')
    .action((name: string) => {
      const wasRunning = unloadAgent(name);
      if (isJsonMode()) jsonOk({ name, was_running: wasRunning });
      else info(wasRunning ? `Unloaded '${name}'.` : `Agent '${name}' is already unloaded.`);
    });

  // Legacy plugin/script compatibility. The canonical name is unload.
  program
    .command('down <name>', { hidden: true })
    .description('Legacy alias for unload')
    .action((name: string) => {
      const wasRunning = unloadAgent(name);
      if (isJsonMode()) jsonOk({ name, was_running: wasRunning });
      else info(wasRunning ? `Unloaded '${name}'.` : `Agent '${name}' is already unloaded.`);
    });

  program
    .command('kill <name>')
    .description('Force-stop a running agent')
    .action((name: string) => {
      if (!agentExists(name)) jsonErr(`Agent '${name}' not found.`);

      const pf = pidfilePath(name);
      const agent = readAgentJson(name);
      const status = inspectVm({ pidFile: pf, disk: agent.disk, monitorSock: monitorSockPath(name) });
      if (status.state !== 'running') {
        if (status.state === 'unknown') {
          jsonErr(`Cannot kill '${name}' safely: ${status.detail}`);
        }
        if (status.stalePidfile) fs.rmSync(pf, { force: true });
        if (isJsonMode()) jsonOk({ name, was_running: false });
        else info(`Agent '${name}' is not running.`);
        return;
      }

      if (!killPid(pf, agent.disk, monitorSockPath(name))) {
        jsonErr(`Could not verify termination of '${name}'; pidfile and monitor socket were retained.`);
      }
      removeMonitorSock(monitorSockPath(name));
      if (isJsonMode()) jsonOk({ name, was_running: true });
      else info(`Killed agent '${name}'.`);
    });

  program
    .command('restart <name>', { hidden: true })
    .description('Legacy alias for service restart')
    .action((name: string) => {
      if (!agentExists(name)) jsonErr(`Agent '${name}' not found.`);
      useAgentKey(name);

      if (!isRunning(pidfilePath(name))) jsonErr(`Agent '${name}' is not running.`);
      if (!isJsonMode()) info(`Restarting Fauxmarchy interface service on '${name}'...`);

      syncAgentEnv(name);
      restartServiceInVm(name);

      if (isJsonMode()) jsonOk({ name });
      else info('Service restarted.');
    });

  program
    .command('service')
    .description('Manage internal instance services')
    .command('restart <name>')
    .description('Restart the Fauxmarchy interface service inside an instance')
    .action((name: string) => {
      if (!agentExists(name)) jsonErr(`Agent '${name}' not found.`);
      useAgentKey(name);
      if (!isRunning(pidfilePath(name))) jsonErr(`Agent '${name}' is not loaded.`);
      if (!isJsonMode()) info(`Restarting Fauxmarchy service on '${name}'...`);
      syncAgentEnv(name);
      restartServiceInVm(name);
      if (isJsonMode()) jsonOk({ name, service: 'interface', restarted: true });
      else info('Service restarted.');
    });

  program
    .command('compact <name>')
    .description("Shrink an agent's overlay (fstrim + qcow2 recompress)")
    .action((name: string) => {
      if (!agentExists(name)) jsonErr(`Agent '${name}' not found.`);
      useAgentKey(name);

      const agent = readAgentJson(name);
      const pf = pidfilePath(name);
      const status = inspectVm({ pidFile: pf, disk: agent.disk, monitorSock: monitorSockPath(name) });
      if (status.state === 'unknown') {
        jsonErr(`Cannot compact '${name}' safely: ${status.detail}`);
      }
      const before = fileSize(agent.disk);

      if (status.state === 'running') {
        if (!isJsonMode()) info(`Zeroing free space inside '${name}'...`);
        sshRun(agent.ssh_port, VM_USER,
          'sudo fstrim -av 2>/dev/null || (sudo dd if=/dev/zero of=/tmp/zero bs=1M 2>/dev/null; sudo rm -f /tmp/zero)',
          { silent: true });
        if (!isJsonMode()) info(`Shutting down '${name}'...`);
        if (!waitForShutdown(pf, monitorSockPath(name), agent.ssh_port)) {
          jsonErr(`Could not verify shutdown of '${name}'; refusing to compact its disk.`);
        }
      }

      if (!isJsonMode()) info('Compacting disk...');
      const tmp = `${agent.disk}.tmp`;
      try {
        if (!qemuImgConvert(agent.disk, tmp, BASE_DISK)) {
          try { fs.unlinkSync(tmp); } catch { /* ignore */ }
          jsonErr('qemu-img convert failed — disk unchanged');
        }
        fs.renameSync(tmp, agent.disk);
      } catch (err) {
        try { fs.unlinkSync(tmp); } catch { /* ignore */ }
        throw err;
      }

      const after = fileSize(agent.disk);
      if (isJsonMode()) jsonOk({ name, before_bytes: before, after_bytes: after });
      else info(`Compacted '${name}': ${formatBytes(before)} → ${formatBytes(after)}`);
    });

  program
    .command('status <name>')
    .description('Check if an agent is running')
    .action((name: string) => {
      if (!agentExists(name)) jsonErr(`Agent '${name}' not found.`);

      const agent = readAgentJson(name);
      const pf = pidfilePath(name);

      const status = inspectVm({ pidFile: pf, disk: agent.disk, monitorSock: monitorSockPath(name) });

      if (status.state === 'running') {
        const pid = status.pid;
        if (isJsonMode()) {
          jsonOk({
            name, status: 'running', pid,
            lifecycle: status.detail,
            ssh_port: agent.ssh_port, app_port: agent.app_port,
            desktop_url: `http://localhost:${agent.app_port}`,
            graphics: agent.graphics ?? null,
          });
        } else {
          info(`Agent '${name}' is running (pid ${pid}).`);
          info(`  SSH:      localhost:${agent.ssh_port}`);
          info(`  Desktop:  http://localhost:${agent.app_port}`);
          info(`  Graphics: ${agent.graphics ?? 'unspecified (legacy agent)'}`);
        }
      } else if (status.state === 'unknown') {
        if (isJsonMode()) {
          jsonOk({
            name, status: 'unknown', lifecycle: status.detail,
            disk_lock: status.diskLock,
            ssh_port: agent.ssh_port, app_port: agent.app_port,
            graphics: agent.graphics ?? null,
          });
        } else {
          info(`Agent '${name}' state is unresolved: ${status.detail}`);
        }
      } else {
        if (status.stalePidfile) fs.rmSync(pf, { force: true });
        removeMonitorSock(monitorSockPath(name));
        if (isJsonMode()) {
          jsonOk({ name, status: 'stopped', ssh_port: agent.ssh_port, app_port: agent.app_port, graphics: agent.graphics ?? null });
        } else {
          info(`Agent '${name}' is stopped.`);
        }
      }
    });

  program
    .command('ssh <name> [cmd...]')
    .description('SSH into an agent')
    .action((name: string, cmd: string[]) => {
      if (!agentExists(name)) jsonErr(`Agent '${name}' not found.`);
      useAgentKey(name);

      const { ssh_port } = readAgentJson(name);

      if (isJsonMode()) {
        if (cmd.length > 0) {
          const { output } = sshRun(ssh_port, VM_USER, cmd.join(' '), { silent: true });
          jsonOk({ name, output });
        } else {
          jsonOk({ name, ssh_port, ssh_user: VM_USER, ssh_host: 'localhost', key: agentKeyPath(name) });
        }
        return;
      }

      sshInteractive(ssh_port, VM_USER, cmd.length > 0 ? cmd.join(' ') : undefined);
    });

  program
    .command('vnc <name>')
    .description('Print the VNC endpoint for an agent')
    .action((name: string) => {
      if (!agentExists(name)) jsonErr(`Agent '${name}' not found.`);
      const { vnc_port } = readAgentJson(name);
      const url = `vnc://localhost:${vnc_port}`;
      if (isJsonMode()) jsonOk({ name, vnc_url: url });
      else info(url);
    });

  program
    .command('provision <name>')
    .description('Re-run master/setup/provision.sh on a running agent')
    .action((name: string) => {
      if (!agentExists(name)) jsonErr(`Agent '${name}' not found.`);
      useAgentKey(name);

      const { ssh_port } = readAgentJson(name);
      if (!isJsonMode()) info(`=== Provisioning '${name}' ===`);

      scpTo(ssh_port, VM_USER, path.join(SETUP_DIR, 'provision.sh'), '/tmp/provision.sh', { silent: true });
      for (const f of ['a11y-harvest.py', 'a11y-action.py', 'a11y-window.py', 'a11y-tree.py', 'curl-wrapper.sh']) {
        scpTo(ssh_port, VM_USER, path.join(SETUP_DIR, f), `/tmp/${f}`, { silent: true });
      }
      const run = sshRun(ssh_port, VM_USER, 'chmod +x /tmp/provision.sh && sudo /tmp/provision.sh', { silent: true });
      if (!run.ok) {
        process.stderr.write(run.output);
        jsonErr('Provisioning failed (see output above).');
      }

      if (isJsonMode()) jsonOk({ name });
      else info('Provisioning complete.');
    });
}
