import * as fs from 'fs';
import * as path from 'path';
import { spawnSync, spawn } from 'child_process';
import {
  CPUS, RAM, UNPACKED_DIR, RENDER_NODE, VM_USER, VM_HOME, SERVICE_DIR, EXTRA_FORWARDS,
  kernelPath, resolveQemuBinary, resolveQemuImgBinary,
} from './config.js';
import { sshRun } from './ssh.js';
import { isJsonMode } from './output.js';

// ── Process helpers ──────────────────────────────────────────────────────────

export type VmState = 'running' | 'stopped' | 'unknown';
export type VmProcessSource = 'pidfile' | 'process-scan';

export interface VmStatus {
  state: VmState;
  pid: number | null;
  source?: VmProcessSource;
  /** Why tracking is not authoritative. Safe to show to callers and plugins. */
  detail: string;
  /** Whether qemu-img could establish that the disk is not held. */
  diskLock: 'free' | 'held' | 'missing' | 'unknown' | 'not-checked';
  /** The pidfile was absent or referred to a dead/reused process. */
  stalePidfile: boolean;
}

interface VmIdentity {
  disk: string;
  pidFile: string;
  monitorSock: string;
}

interface ProcessProbe {
  state: 'alive' | 'dead' | 'unknown';
  commandLine?: string[];
}

function inferredDisk(pidFile: string): string {
  const dir = path.dirname(pidFile);
  const agentDisk = path.join(dir, 'disk.qcow2');
  return fs.existsSync(agentDisk) ? agentDisk : path.join(dir, 'base.qcow2');
}

function inferredMonitorSock(pidFile: string): string {
  return path.join(path.dirname(pidFile), 'qemu-monitor.sock');
}

function identityFor(pidFile: string, disk?: string, monitorSock?: string): VmIdentity {
  return {
    disk: disk ?? inferredDisk(pidFile),
    pidFile,
    monitorSock: monitorSock ?? inferredMonitorSock(pidFile),
  };
}

function pidProbe(pid: number, procRoot = '/proc'): ProcessProbe {
  try {
    process.kill(pid, 0);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ESRCH') return { state: 'dead' };
    return { state: 'unknown' };
  }

  try {
    const raw = fs.readFileSync(path.join(procRoot, String(pid), 'cmdline'));
    const commandLine = raw.toString('utf8').split('\0').filter(Boolean);
    return commandLine.length > 0 ? { state: 'alive', commandLine } : { state: 'unknown' };
  } catch {
    // The process is visible to kill(2), but its command line is not. It is not
    // safe to treat that as QEMU: permissions and PID namespaces can hide it.
    return { state: 'unknown' };
  }
}

function isQemuFor(identity: VmIdentity, commandLine: string[]): boolean {
  const executable = path.basename(commandLine[0] ?? '');
  if (executable !== path.basename(resolveQemuBinary())) return false;

  const hasPair = (flag: string, expected: string): boolean => {
    const index = commandLine.indexOf(flag);
    return index >= 0 && commandLine[index + 1] === expected;
  };
  const driveIndex = commandLine.indexOf('-drive');
  const drive = driveIndex >= 0 ? commandLine[driveIndex + 1] : undefined;
  const monitorIndex = commandLine.indexOf('-monitor');
  const monitor = monitorIndex >= 0 ? commandLine[monitorIndex + 1] : undefined;
  return hasPair('-pidfile', identity.pidFile)
    && monitor !== undefined
    && monitor?.startsWith(`unix:${identity.monitorSock},`) === true
    && drive?.startsWith(`file=${identity.disk},`) === true;
}

function scanQemuProcesses(identity: VmIdentity, procRoot = '/proc'): number[] {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(procRoot, { withFileTypes: true });
  } catch {
    return [];
  }
  const matches: number[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !/^\d+$/.test(entry.name)) continue;
    const pid = Number(entry.name);
    try {
      const raw = fs.readFileSync(path.join(procRoot, entry.name, 'cmdline'));
      const commandLine = raw.toString('utf8').split('\0').filter(Boolean);
      if (commandLine.length > 0 && isQemuFor(identity, commandLine)) matches.push(pid);
    } catch {
      // Processes can disappear between readdir and cmdline. That is normal.
    }
  }
  return matches.sort((a, b) => a - b);
}

function diskLockState(disk: string): VmStatus['diskLock'] {
  if (!fs.existsSync(disk)) return 'missing';
  const result = spawnSync(resolveQemuImgBinary(), ['info', disk], { encoding: 'utf8', stdio: 'pipe' });
  if (result.status === 0) return 'free';
  const output = `${result.stdout ?? ''}\n${result.stderr ?? ''}`;
  if (/lock|already in use|failed to get.*write/i.test(output)) return 'held';
  return 'unknown';
}

function writeRecoveredPid(pidFile: string, pid: number): void {
  fs.mkdirSync(path.dirname(pidFile), { recursive: true });
  const temporary = `${pidFile}.recovered-${process.pid}`;
  fs.writeFileSync(temporary, `${pid}\n`, { mode: 0o600 });
  try {
    fs.renameSync(temporary, pidFile);
  } catch {
    try { fs.rmSync(temporary, { force: true }); } catch { /* ignore */ }
  }
}

function startLockPath(pidFile: string): string {
  return `${pidFile}.start.lock`;
}

export function operationLockPath(pidFile: string): string {
  // The reservation must outlive recursive removal of the instance directory.
  // Keep it beside the instance directory, not inside it.
  const instanceDir = path.dirname(pidFile);
  return path.join(path.dirname(instanceDir), `.${path.basename(instanceDir)}.operation.lock`);
}

function processIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

/**
 * Reserve the instance lifecycle for one host-side operation.
 *
 * Loading already has a short start lock, but deletion and preservation need a
 * reservation that spans their preflight, confirmation, guest shutdown and
 * disk operations. A dead owner is safe to clear; a live or unverifiable owner
 * blocks the operation without touching its process.
 */
export function acquireVmOperationLock(pidFile: string): (() => void) | null {
  const lock = operationLockPath(pidFile);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    let fd: number;
    try {
      fd = fs.openSync(lock, 'wx', 0o600);
      fs.writeSync(fd, `${process.pid}\n`);
      fs.closeSync(fd);
      let released = false;
      return () => {
        if (released) return;
        released = true;
        try { fs.rmSync(lock, { force: true }); } catch { /* best effort */ }
      };
    } catch (error) {
      try { if (fd! !== undefined) fs.closeSync(fd!); } catch { /* ignore */ }
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') return null;
      let owner: number | null = null;
      try {
        const parsed = Number.parseInt(fs.readFileSync(lock, 'utf8').trim(), 10);
        if (Number.isInteger(parsed) && parsed > 0) owner = parsed;
      } catch {
        return null;
      }
      if (owner === null || processIsAlive(owner)) return null;
      try { fs.rmSync(lock, { force: true }); } catch { return null; }
    }
  }
  return null;
}

export function inspectVm(options: {
  pidFile: string;
  disk?: string;
  monitorSock?: string;
  /** Test hook; production always uses the host process table. */
  procRoot?: string;
}): VmStatus {
  const identity = identityFor(options.pidFile, options.disk, options.monitorSock);
  const pid = readPid(identity.pidFile);
  const candidates = scanQemuProcesses(identity, options.procRoot);

  if (candidates.length > 0) {
    const recovered = candidates[0];
    if (pid !== recovered) writeRecoveredPid(identity.pidFile, recovered);
    return {
      state: 'running', pid: recovered, source: pid === recovered ? 'pidfile' : 'process-scan',
      detail: pid === recovered ? 'QEMU identity matches the pidfile.' : 'Recovered QEMU from its command line.',
      diskLock: 'held', stalePidfile: pid !== recovered,
    };
  }

  if (pid !== null) {
    const probe = pidProbe(pid, options.procRoot);
    if (probe.state === 'unknown') {
      return {
        state: 'unknown', pid, detail: 'The pid exists but its command line cannot be verified; refusing to act on it.',
        diskLock: 'unknown', stalePidfile: false,
      };
    }
    if (probe.state === 'alive') {
      const lock = diskLockState(identity.disk);
      if (lock === 'held' || lock === 'unknown') {
        return {
          state: 'unknown', pid,
          detail: lock === 'held'
            ? 'The pidfile points to a different process and the disk is locked; ownership is unresolved.'
            : 'The pidfile points to a different process and disk ownership could not be established.',
          diskLock: lock, stalePidfile: true,
        };
      }
      return {
        state: 'stopped', pid: null,
        detail: 'The pidfile points to a different process; it was not touched.',
        diskLock: lock, stalePidfile: true,
      };
    }
  }

  const lock = diskLockState(identity.disk);
  if (lock === 'held' || lock === 'unknown') {
    return {
      state: 'unknown', pid: null,
      detail: lock === 'held'
        ? 'The disk is locked, but no matching QEMU command line is visible.'
        : 'The disk owner could not be established.',
      diskLock: lock, stalePidfile: pid !== null,
    };
  }
  return {
    state: 'stopped', pid: null,
    detail: pid === null ? 'No matching QEMU process or pidfile.' : 'The recorded QEMU process has terminated.',
    diskLock: lock, stalePidfile: pid !== null,
  };
}

/** True only for a QEMU process whose command line names this VM's files. */
export function isRunning(pidFile: string, disk?: string, monitorSock?: string): boolean {
  return inspectVm({ pidFile, disk, monitorSock }).state === 'running';
}

export function readPid(pidFile: string): number | null {
  if (!fs.existsSync(pidFile)) return null;
  const pid = parseInt(fs.readFileSync(pidFile, 'utf8').trim(), 10);
  return isNaN(pid) ? null : pid;
}

export function killPid(pidFile: string, disk?: string, monitorSock?: string): boolean {
  const status = inspectVm({ pidFile, disk, monitorSock });
  if (status.state === 'unknown') return false;
  if (status.state === 'stopped') {
    if (status.stalePidfile) fs.rmSync(pidFile, { force: true });
    return true;
  }
  if (status.pid === null) return false;

  try {
    process.kill(status.pid, 'SIGKILL');
  } catch {
    return false;
  }

  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const probe = pidProbe(status.pid);
    if (probe.state === 'dead') {
      fs.rmSync(pidFile, { force: true });
      return true;
    }
    if (probe.state === 'unknown') return false;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
  }
  // Keep both pieces of metadata when termination was not proven. A later
  // invocation can still identify and stop the same guest safely.
  return false;
}

export function removeMonitorSock(sock: string): void {
  try { fs.rmSync(sock, { force: true }); } catch { /* ignore */ }
}

// ── Credential injection ─────────────────────────────────────────────────────
// The guest disk is never mounted or modified before boot. An SSH key and a
// passwordless-sudo drop-in arrive as a systemd credential through the SMBIOS
// table, which systemd-tmpfiles materialises on first boot. Regenerate the key
// per boot; never bake one into the image.

export function credentialPayload(
  pubkey: string,
  user: string = VM_USER,
  home: string = VM_HOME,
): string {
  const key = pubkey.trim();
  if (!key.startsWith('ssh-')) {
    throw new Error('credentialPayload: expected an ssh public key');
  }
  const tmpfiles = [
    `d ${home}/.ssh 0700 ${user} ${user} -`,
    `f+ ${home}/.ssh/authorized_keys 0600 ${user} ${user} - ${key}`,
    `f+ /etc/sudoers.d/99-agent 0440 root root - ${user} ALL=(ALL) NOPASSWD:ALL`,
  ].join('\n');
  return Buffer.from(tmpfiles + '\n', 'utf8').toString('base64');
}

// ── QEMU args ────────────────────────────────────────────────────────────────

export type Graphics = 'gl' | 'vnc' | 'none';

export interface QemuArgsOptions {
  disk: string;
  /** The agent's own volume, mounted at /home inside the guest. */
  homeDisk?: string;
  sshPort: number;
  pidFile: string;
  monitorSock: string;
  /** base64 tmpfiles payload from credentialPayload() */
  credential: string;
  appPort?: number;
  /** Extra host:guest forwards; defaults to OPEN_COMPUTER_FORWARDS. */
  extraForwards?: Array<{ host: number; guest: number }>;
  dev?: boolean;
  graphics?: Graphics;
  vncDisplay?: number;
  kernelDir?: string;
}

/** q35 + KVM + host passthrough. One platform, no matrix. */
export function buildMachineArgs(): string[] {
  return ['-machine', 'q35', '-accel', 'kvm', '-cpu', 'host'];
}

/**
 * virgl is the only working accelerated path: the guest renders through the
 * host GPU and wlr-screencopy reads it back. `vnc` is the escape hatch for a
 * host with no render node; `none` for headless lifecycle tests.
 */
export function graphicsArgs(
  graphics: Graphics = 'gl',
  vncDisplay = 0,
  renderNode: string = RENDER_NODE,
): string[] {
  if (graphics === 'vnc') {
    return ['-device', 'virtio-vga', '-vnc', `127.0.0.1:${5900 + vncDisplay}`];
  }
  if (graphics === 'none') {
    return ['-device', 'virtio-vga', '-display', 'none'];
  }
  return [
    '-device', 'virtio-vga-gl',
    '-display', `egl-headless,rendernode=${renderNode}`,
  ];
}

/**
 * Without a keyboard device the compositor gets no seat keyboard: focus
 * dispatches return ok and typed text vanishes. Never optional.
 */
export function inputDeviceArgs(): string[] {
  return ['-device', 'qemu-xhci', '-device', 'usb-kbd', '-device', 'usb-tablet'];
}

/** Boot the image's own kernel: no bootloader, no firmware, SSH in ~5s. */
export function kernelArgs(dir: string = UNPACKED_DIR): string[] {
  const cmdline = fs.readFileSync(kernelPath('cmdline', dir), 'utf8').trim();
  return [
    '-kernel', kernelPath('vmlinuz', dir),
    '-initrd', kernelPath('initrd', dir),
    '-append', cmdline,
  ];
}

export function buildQemuArgs(opts: QemuArgsOptions): string[] {
  const {
    disk, homeDisk, sshPort, pidFile, monitorSock, credential,
    appPort, dev, graphics = 'gl', vncDisplay = 0, kernelDir,
  } = opts;

  let netdev = `user,id=net0,hostfwd=tcp:127.0.0.1:${sshPort}-:22`;
  if (appPort !== undefined) {
    netdev += `,hostfwd=tcp:127.0.0.1:${appPort}-:8080`;
  }
  for (const forward of opts.extraForwards ?? EXTRA_FORWARDS) {
    netdev += `,hostfwd=tcp:127.0.0.1:${forward.host}-:${forward.guest}`;
  }

  const args: string[] = [
    ...buildMachineArgs(),
    '-smp', String(CPUS),
    '-m', RAM,
    ...kernelArgs(kernelDir),
    '-drive', `file=${disk},format=qcow2,if=none,id=d0,discard=unmap,detect-zeroes=unmap`,
    '-device', 'virtio-blk-pci,drive=d0',
    // Second disk: the user's own volume. Absent for agents created before the
    // split, and for the base image itself.
    ...(homeDisk
      ? [
          '-drive', `file=${homeDisk},format=qcow2,if=none,id=d1,discard=unmap,detect-zeroes=unmap`,
          '-device', 'virtio-blk-pci,drive=d1',
        ]
      : []),
    '-smbios', `type=11,value=io.systemd.credential.binary:tmpfiles.extra=${credential}`,
    ...graphicsArgs(graphics, vncDisplay),
    ...inputDeviceArgs(),
    '-device', 'virtio-rng-pci',
    '-device', 'virtio-net-pci,netdev=net0',
    '-netdev', netdev,
    '-pidfile', pidFile,
    '-monitor', `unix:${monitorSock},server,nowait`,
  ];

  // Dev mode shares services/ into the guest over 9p so edits reload live.
  if (dev) {
    args.push(
      '-fsdev', `local,id=svc,path=${SERVICE_DIR},security_model=mapped-xattr`,
      '-device', 'virtio-9p-pci,fsdev=svc,mount_tag=open_computer_service',
    );
  }

  return args;
}

// ── Start/stop helpers ───────────────────────────────────────────────────────

interface StartVmOptions extends QemuArgsOptions {
  daemonize?: boolean;
}

export function startVm(opts: StartVmOptions): boolean {
  const { pidFile, daemonize = true } = opts;
  const releaseOperation = acquireVmOperationLock(pidFile);
  if (!releaseOperation) {
    if (!isJsonMode()) console.error('Refusing to start: another instance lifecycle operation is in progress or unresolved.');
    return false;
  }
  let lockFd: number | undefined;
  let startLockAcquired = false;
  try {
    try {
      const before = inspectVm({ pidFile, disk: opts.disk, monitorSock: opts.monitorSock });
      if (before.state === 'running') {
        if (!isJsonMode()) console.log(`Already running (pid ${before.pid}).`);
        return true;
      }
      if (before.state === 'unknown') {
        if (!isJsonMode()) console.error(`Refusing to start: ${before.detail}`);
        return false;
      }
      lockFd = fs.openSync(startLockPath(pidFile), 'wx', 0o600);
      startLockAcquired = true;
      fs.writeSync(lockFd, `${process.pid}\n`);
    } catch {
      if (!isJsonMode()) console.error('Refusing to start: another start is in progress or its state is unresolved.');
      return false;
    }

    try {
      // Re-check after taking the lock. Another CLI may have started the VM just
      // before this process acquired it.
      const current = inspectVm({ pidFile, disk: opts.disk, monitorSock: opts.monitorSock });
    if (current.state === 'running') {
      if (!isJsonMode()) console.log(`Already running (pid ${current.pid}).`);
      return true;
    }
    if (current.state === 'unknown') {
      if (!isJsonMode()) console.error(`Refusing to start: ${current.detail}`);
      return false;
    }
    // Tracking metadata is shared state. Do not remove it until the exclusive
    // start lock is held and the second inspection still says it is safe to
    // replace. Otherwise a concurrent launcher can lose the only evidence that
    // identifies a running or unresolved guest.
    if (current.stalePidfile) fs.rmSync(pidFile, { force: true });
    removeMonitorSock(opts.monitorSock);

    const binary = resolveQemuBinary();
    const args = buildQemuArgs(opts);

    if (daemonize) {
      const result = spawnSync(binary, [...args, '-daemonize'], { encoding: 'utf8', stdio: 'pipe' });
      if (!isJsonMode() && result.stdout) process.stdout.write(result.stdout);
      if (!isJsonMode() && result.stderr) process.stderr.write(result.stderr);
      if (result.status !== 0) {
        const afterFailure = inspectVm({ pidFile, disk: opts.disk, monitorSock: opts.monitorSock });
        if (afterFailure.state === 'unknown') {
          if (!isJsonMode()) console.error(`QEMU did not start cleanly; ${afterFailure.detail}`);
        } else {
          if (!isJsonMode()) console.error('Failed to start QEMU.');
        }
        return false;
      }
    } else {
      const child = spawn(binary, args, { stdio: 'inherit', detached: true });
      child.unref();
    }

    const started = Date.now();
    while (Date.now() - started < 5000) {
      const status = inspectVm({ pidFile, disk: opts.disk, monitorSock: opts.monitorSock });
      if (status.state === 'running') {
        if (!isJsonMode()) console.log(`Started (pid ${status.pid}).`);
        return true;
      }
      // Busy-wait for the pidfile; a five-second window is cheap.
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
    }

    const after = inspectVm({ pidFile, disk: opts.disk, monitorSock: opts.monitorSock });
    if (!isJsonMode()) console.error(after.state === 'unknown'
      ? `Failed to start with VM state unresolved: ${after.detail}`
      : 'Failed to start (QEMU identity not found after 5s).');
    return false;
    } finally {
      try { if (lockFd !== undefined) fs.closeSync(lockFd); } catch { /* ignore */ }
      if (startLockAcquired) {
        try { fs.rmSync(startLockPath(pidFile), { force: true }); } catch { /* ignore */ }
      }
    }
  } finally {
    releaseOperation();
  }
}

// ── qemu-img wrappers ────────────────────────────────────────────────────────

/**
 * A blank home volume with a filesystem already on it.
 *
 * `qemu-img create` produces a disk with no filesystem, and the guest cannot
 * format its own /home on first boot without either guessing (is this disk
 * mine?) or running mkfs as root on a device it did not create. So the volume
 * is built here: a sparse raw file, mkfs on it, then wrapped as qcow2. The label
 * is how the guest recognises it — by name, never by device path.
 */
export function qemuImgCreateHome(file: string, size: string, label = 'oc-home'): boolean {
  const raw = `${file}.raw`;
  try { fs.unlinkSync(raw); } catch {}
  try { fs.unlinkSync(file); } catch {}

  const created = spawnSync('qemu-img', ['create', '-f', 'raw', raw, size], { encoding: 'utf8' });
  if (created.status !== 0) {
    console.error(created.stderr || 'qemu-img create (raw) failed');
    return false;
  }
  // -F forces mkfs onto a regular file; without it mke2fs refuses, because the
  // target is not a block device and it assumes a typo.
  const mkfs = spawnSync('mkfs.ext4', ['-q', '-F', '-L', label, raw], { encoding: 'utf8' });
  if (mkfs.status !== 0) {
    console.error(mkfs.stderr || 'mkfs.ext4 failed');
    try { fs.unlinkSync(raw); } catch {}
    return false;
  }
  const conv = spawnSync('qemu-img', ['convert', '-f', 'raw', '-O', 'qcow2', raw, file], { encoding: 'utf8' });
  try { fs.unlinkSync(raw); } catch {}
  if (conv.status !== 0) {
    console.error(conv.stderr || 'qemu-img convert failed');
    return false;
  }
  return true;
}

export function qemuImgCreate(file: string, backingFile: string, size: string): boolean {
  const result = spawnSync(resolveQemuImgBinary(), [
    'create', '-f', 'qcow2', '-b', backingFile, '-F', 'qcow2', file, size,
  ], { stdio: 'pipe' });
  return result.status === 0;
}

export function qemuImgConvert(src: string, dst: string, backingFile?: string): boolean {
  const args = [
    'convert', '-O', 'qcow2', '-c',
    ...(backingFile ? ['-B', backingFile, '-F', 'qcow2'] : []),
    src, dst,
  ];
  const result = spawnSync(resolveQemuImgBinary(), args, { stdio: 'inherit' });
  return result.status === 0;
}

export function fileSize(filePath: string): number {
  try { return fs.statSync(filePath).size; } catch { return 0; }
}

export function formatBytes(bytes: number): string {
  if (bytes === 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.floor(Math.log(bytes) / Math.log(1024));
  return `${(bytes / Math.pow(1024, i)).toFixed(1)} ${units[i]}`;
}

// ── Graceful shutdown ────────────────────────────────────────────────────────

export interface WaitForShutdownOptions {
  /** Test hook; production uses inspectVm and the normal grace period. */
  inspect?: () => VmStatus;
  timeoutMs?: number;
  pollMs?: number;
}

export function waitForShutdown(
  pidFile: string,
  monitorSock: string,
  sshPort?: number,
  options: WaitForShutdownOptions = {},
): boolean {
  const inspect = options.inspect ?? (() => inspectVm({ pidFile, monitorSock }));
  const initial = inspect();
  if (initial.state === 'stopped') {
    if (initial.stalePidfile) fs.rmSync(pidFile, { force: true });
    removeMonitorSock(monitorSock);
    if (!isJsonMode()) process.stdout.write(' stopped.\n');
    return true;
  }
  if (initial.state === 'unknown') {
    if (!isJsonMode()) process.stderr.write(`\nCannot shut down safely: ${initial.detail}\n`);
    return false;
  }
  if (sshPort !== undefined) {
    if (!isJsonMode()) process.stdout.write('Shutting down via SSH...');
    sshRun(sshPort, VM_USER, 'sudo shutdown -h now', { silent: true });
  } else {
    // Fallback: ACPI power-down via the QEMU monitor socket.
    if (!isJsonMode()) process.stdout.write('Sending ACPI shutdown...');
    try {
      spawnSync('sh', ['-c', `echo system_powerdown | socat - UNIX-CONNECT:${monitorSock}`], {
        stdio: 'pipe',
      });
    } catch { /* socat may be absent */ }
  }

  // An Omarchy guest takes ~50s to power off (snapshot sync and plymouth).
  // M2 disables the snapshot hook, but the CLI must not force-kill a clean
  // shutdown in the meantime.
  const timeoutMs = options.timeoutMs ?? 120_000;
  const pollMs = options.pollMs ?? 1000;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const status = inspect();
    if (status.state === 'stopped') {
      if (!isJsonMode()) process.stdout.write(' stopped.\n');
      fs.rmSync(pidFile, { force: true });
      removeMonitorSock(monitorSock);
      return true;
    }
    if (!isJsonMode()) process.stdout.write('.');
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, pollMs);
  }

  // Graceful unload is deliberately not a disguised kill. The caller may be
  // preserving a home volume or compacting an overlay, so an unresolved guest
  // must retain its tracking metadata and block every destructive follow-up.
  if (!isJsonMode()) process.stdout.write(' unresolved.\n');
  return false;
}
