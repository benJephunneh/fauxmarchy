import * as fs from 'fs';
import * as path from 'path';
import { spawnSync, spawn } from 'child_process';
import {
  CPUS, RAM, UNPACKED_DIR, RENDER_NODE, VM_USER, VM_HOME, SERVICE_DIR, EXTRA_FORWARDS,
  kernelPath, resolveQemuBinary, resolveQemuImgBinary,
} from './config.js';
import { sshRun } from './ssh.js';

// ── Process helpers ──────────────────────────────────────────────────────────

export function isRunning(pidFile: string): boolean {
  if (!fs.existsSync(pidFile)) return false;
  try {
    const pid = parseInt(fs.readFileSync(pidFile, 'utf8').trim(), 10);
    if (isNaN(pid)) return false;
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export function readPid(pidFile: string): number | null {
  if (!fs.existsSync(pidFile)) return null;
  const pid = parseInt(fs.readFileSync(pidFile, 'utf8').trim(), 10);
  return isNaN(pid) ? null : pid;
}

export function killPid(pidFile: string): void {
  const pid = readPid(pidFile);
  if (pid !== null) {
    try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
  }
  fs.rmSync(pidFile, { force: true });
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

  if (isRunning(pidFile)) {
    console.log(`Already running (pid ${readPid(pidFile)}).`);
    return true;
  }

  const binary = resolveQemuBinary();
  const args = buildQemuArgs(opts);

  if (daemonize) {
    const result = spawnSync(binary, [...args, '-daemonize'], { stdio: 'inherit' });
    if (result.status !== 0) {
      console.error('Failed to start QEMU.');
      return false;
    }
  } else {
    const child = spawn(binary, args, { stdio: 'inherit', detached: true });
    child.unref();
  }

  const started = Date.now();
  while (Date.now() - started < 5000) {
    if (isRunning(pidFile)) {
      console.log(`Started (pid ${readPid(pidFile)}).`);
      return true;
    }
    // Busy-wait for the pidfile; a five-second window is cheap.
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
  }

  console.error('Failed to start (pidfile not found after 5s).');
  return false;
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

export function waitForShutdown(
  pidFile: string,
  monitorSock: string,
  sshPort?: number,
): void {
  if (sshPort !== undefined) {
    process.stdout.write('Shutting down via SSH...');
    sshRun(sshPort, VM_USER, 'sudo shutdown -h now', { silent: true });
  } else {
    // Fallback: ACPI power-down via the QEMU monitor socket.
    process.stdout.write('Sending ACPI shutdown...');
    try {
      spawnSync('sh', ['-c', `echo system_powerdown | socat - UNIX-CONNECT:${monitorSock}`], {
        stdio: 'pipe',
      });
    } catch { /* socat may be absent */ }
  }

  // An Omarchy guest takes ~50s to power off (snapshot sync and plymouth).
  // M2 disables the snapshot hook, but the CLI must not force-kill a clean
  // shutdown in the meantime.
  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline) {
    if (!isRunning(pidFile)) {
      process.stdout.write(' stopped.\n');
      fs.rmSync(pidFile, { force: true });
      removeMonitorSock(monitorSock);
      return;
    }
    process.stdout.write('.');
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1000);
  }

  process.stdout.write(' force-killing.\n');
  killPid(pidFile);
  removeMonitorSock(monitorSock);
}
