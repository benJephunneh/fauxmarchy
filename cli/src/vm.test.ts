import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  buildMachineArgs, graphicsArgs, inputDeviceArgs, buildQemuArgs, credentialPayload,
  inspectVm, killPid, startVm, waitForShutdown, acquireVmOperationLock, operationLockPath, type VmStatus,
} from './vm.js';
import { parseForwards } from './config.js';
import { setJsonMode } from './output.js';

// These lock in the three things that silently "work" while producing a
// unusable guest: no virgl, no keyboard, and a guest disk booted through
// firmware instead of its own kernel.

function kernelFixture(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kernel-'));
  fs.writeFileSync(path.join(dir, 'vmlinuz'), 'kernel');
  fs.writeFileSync(path.join(dir, 'initrd'), 'initrd');
  fs.writeFileSync(path.join(dir, 'cmdline'), 'root=PARTUUID=abc rootflags=subvol=@ rw\n');
  return dir;
}

test('buildMachineArgs: q35 + KVM + host passthrough, no platform matrix', () => {
  assert.deepEqual(buildMachineArgs(), ['-machine', 'q35', '-accel', 'kvm', '-cpu', 'host']);
});

test('graphicsArgs: gl uses virtio-vga-gl with an explicit render node', () => {
  assert.deepEqual(
    graphicsArgs('gl', 0, '/dev/dri/renderD128'),
    ['-device', 'virtio-vga-gl', '-display', 'egl-headless,rendernode=/dev/dri/renderD128'],
  );
});

test('graphicsArgs: vnc exposes QEMU VNC one above the base display', () => {
  assert.deepEqual(
    graphicsArgs('vnc', 3),
    ['-device', 'virtio-vga', '-vnc', '127.0.0.1:5903'],
  );
});

test('inputDeviceArgs: a real keyboard is always present', () => {
  const args = inputDeviceArgs();
  assert.ok(args.includes('usb-kbd'), 'without usb-kbd, focus and typing silently no-op');
  assert.ok(args.includes('usb-tablet'));
  assert.ok(args.includes('qemu-xhci'));
});

test('credentialPayload: decodes to ssh key plus passwordless sudo', () => {
  const pub = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITESTKEY agent@test';
  const decoded = Buffer.from(credentialPayload(pub, 'omarchy', '/home/omarchy'), 'base64').toString('utf8');
  assert.match(decoded, /d \/home\/omarchy\/\.ssh 0700 omarchy omarchy -/);
  assert.match(decoded, /f\+ \/home\/omarchy\/\.ssh\/authorized_keys 0600 omarchy omarchy - ssh-ed25519 /);
  assert.match(decoded, /f\+ \/etc\/sudoers\.d\/99-agent 0440 root root - omarchy ALL=\(ALL\) NOPASSWD:ALL/);
});

test('credentialPayload: refuses anything that is not a public key', () => {
  assert.throws(() => credentialPayload('not-a-key'), /expected an ssh public key/);
});

test('buildQemuArgs: boots the image kernel, no firmware, no ISO', () => {
  const kernelDir = kernelFixture();
  const args = buildQemuArgs({
    disk: '/tmp/disk.qcow2',
    sshPort: 2222,
    appPort: 9800,
    pidFile: '/tmp/qemu.pid',
    monitorSock: '/tmp/mon.sock',
    credential: 'Zm9v',
    graphics: 'gl',
    kernelDir,
  });

  assert.ok(args.includes('-kernel'));
  assert.ok(args.includes('-initrd'));
  assert.ok(args.includes('-append'));
  assert.ok(!args.includes('-drive') || !args.join(' ').includes('if=pflash'),
    'the guest boots its own kernel, so there must be no pflash firmware');
  assert.ok(!args.join(' ').includes('media=cdrom'));

  const netdev = args[args.indexOf('-netdev') + 1];
  assert.match(netdev, /hostfwd=tcp:127\.0\.0\.1:2222-:22/);
  assert.match(netdev, /hostfwd=tcp:127\.0\.0\.1:9800-:8080/);

  const smbios = args[args.indexOf('-smbios') + 1];
  assert.match(smbios, /io\.systemd\.credential\.binary:tmpfiles\.extra=Zm9v/);
});

test('buildQemuArgs: dev mode mounts services/ over 9p', () => {
  const kernelDir = kernelFixture();
  const args = buildQemuArgs({
    disk: '/tmp/disk.qcow2',
    sshPort: 2222,
    pidFile: '/tmp/qemu.pid',
    monitorSock: '/tmp/mon.sock',
    credential: 'Zm9v',
    graphics: 'none',
    dev: true,
    kernelDir,
  });
  assert.ok(args.join(' ').includes('mount_tag=open_computer_service'));
});

// The home volume is the difference between a rebake costing a boot and a rebake
// costing a login, so it has to be attached — and an agent created before the
// split must still boot without one.
test('qemu args: the home volume is a second disk, attached only when present', () => {
  const base = {
    disk: '/tmp/disk.qcow2',
    sshPort: 2222,
    pidFile: '/tmp/qemu.pid',
    monitorSock: '/tmp/mon.sock',
    credential: 'AAAA',
    graphics: 'none' as const,
    kernelDir: kernelFixture(),
  };
  const without = buildQemuArgs(base).join(' ');
  assert.ok(!without.includes('id=d1'), 'no second disk when there is no home volume');

  const withHome = buildQemuArgs({ ...base, homeDisk: '/tmp/home.qcow2' }).join(' ');
  assert.match(withHome, /file=\/tmp\/home\.qcow2/);
  assert.match(withHome, /virtio-blk-pci,drive=d1/);
});

test('parseForwards: host:guest pairs, whitespace tolerated, invalid entries dropped', () => {
  assert.deepEqual(parseForwards('3000:3000, 8081:80'), [
    { host: 3000, guest: 3000 },
    { host: 8081, guest: 80 },
  ]);
  assert.deepEqual(parseForwards(undefined), []);
  assert.deepEqual(parseForwards('  '), []);
  for (const bad of ['3000', '3000:', ':80', '0:1', '70000:1', 'a:b', '1:2:3']) {
    assert.deepEqual(parseForwards(bad), [], bad);
  }
  // First mapping for a host port wins, so one port is never forwarded twice.
  assert.deepEqual(parseForwards('4000:1,4000:2'), [{ host: 4000, guest: 1 }]);
});

test('buildQemuArgs: extra forwards ride on the same user-netdev, loopback only', () => {
  const kernelDir = kernelFixture();
  const args = buildQemuArgs({
    disk: '/tmp/disk.qcow2',
    sshPort: 2222,
    appPort: 9800,
    extraForwards: [{ host: 38890, guest: 38886 }],
    pidFile: '/tmp/qemu.pid',
    monitorSock: '/tmp/mon.sock',
    credential: 'Zm9v',
    graphics: 'none',
    kernelDir,
  });
  const netdev = args[args.indexOf('-netdev') + 1];
  assert.match(netdev, /hostfwd=tcp:127\.0\.0\.1:38890-:38886/);
  assert.ok(!netdev.includes('0.0.0.0'), 'forwards must not listen beyond loopback');
  // A second netdev would mean a second NIC; extra forwards must not create one.
  assert.equal(args.filter((arg) => arg === '-netdev').length, 1);
});

function fakeProc(root: string, pid: number, commandLine: string[]): void {
  const dir = path.join(root, String(pid));
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'cmdline'), Buffer.from(commandLine.join('\0') + '\0'));
}

test('inspectVm: recovers a missing pidfile only from an exact QEMU command line', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'proc-'));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vm-'));
  const disk = path.join(dir, 'disk.qcow2');
  const pidFile = path.join(dir, 'qemu.pid');
  const monitorSock = path.join(dir, 'qemu-monitor.sock');
  fs.writeFileSync(disk, 'synthetic disk placeholder');
  fakeProc(root, 4321, [
    'qemu-system-x86_64',
    '-drive', `file=${disk},format=qcow2,if=none,id=d0`,
    '-pidfile', pidFile,
    '-monitor', `unix:${monitorSock},server,nowait`,
  ]);

  const status = inspectVm({ pidFile, disk, monitorSock, procRoot: root });
  assert.equal(status.state, 'running');
  assert.equal(status.pid, 4321);
  assert.equal(status.source, 'process-scan');
  assert.equal(status.stalePidfile, true);
  assert.equal(fs.readFileSync(pidFile, 'utf8'), '4321\n');
});

test('inspectVm and killPid: a reused PID is stale and is never terminated', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vm-'));
  const disk = path.join(dir, 'disk.qcow2');
  const pidFile = path.join(dir, 'qemu.pid');
  fs.writeFileSync(pidFile, `${process.pid}\n`);

  const status = inspectVm({ pidFile, disk });
  assert.equal(status.state, 'stopped');
  assert.equal(status.stalePidfile, true);
  assert.match(status.detail, /different process/);
  assert.equal(killPid(pidFile, disk), true);
  assert.doesNotThrow(() => process.kill(process.pid, 0));
  assert.equal(fs.existsSync(pidFile), false);
});

test('inspectVm: a reused PID stays unknown when disk ownership is unresolved', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vm-'));
  const disk = path.join(dir, 'disk.qcow2');
  const pidFile = path.join(dir, 'qemu.pid');
  fs.mkdirSync(disk);
  fs.writeFileSync(pidFile, `${process.pid}\n`);

  const status = inspectVm({ pidFile, disk });
  assert.equal(status.state, 'unknown');
  assert.equal(status.pid, process.pid);
  assert.equal(status.diskLock, 'unknown');
  assert.equal(status.stalePidfile, true);
  assert.match(status.detail, /ownership could not be established/);
  assert.equal(fs.existsSync(pidFile), true);
});

test('startVm: an existing start lock blocks a second launcher', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vm-'));
  const pidFile = path.join(dir, 'qemu.pid');
  fs.writeFileSync(`${pidFile}.start.lock`, 'synthetic\n');
  const started = startVm({
    disk: path.join(dir, 'disk.qcow2'),
    sshPort: 29999,
    pidFile,
    monitorSock: path.join(dir, 'qemu-monitor.sock'),
    credential: 'synthetic',
    graphics: 'none',
    kernelDir: kernelFixture(),
  });
  assert.equal(started, false);
  assert.equal(fs.existsSync(`${pidFile}.start.lock`), true);
});

test('startVm: deletion or preservation reservation blocks a concurrent loader', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vm-operation-lock-'));
  const instanceDir = path.join(dir, 'agent');
  fs.mkdirSync(instanceDir);
  const pidFile = path.join(instanceDir, 'qemu.pid');
  const release = acquireVmOperationLock(pidFile);
  assert.ok(release);
  try {
    // The reservation is intentionally outside the instance directory, so a
    // recursive delete cannot erase the exclusion before the caller releases it.
    fs.rmSync(instanceDir, { recursive: true, force: true });
    assert.equal(fs.existsSync(operationLockPath(pidFile)), true);
    const started = startVm({
      disk: path.join(instanceDir, 'disk.qcow2'),
      sshPort: 29997,
      pidFile,
      monitorSock: path.join(instanceDir, 'qemu-monitor.sock'),
      credential: 'synthetic',
      graphics: 'none',
      kernelDir: kernelFixture(),
    });
    assert.equal(started, false);
    assert.equal(fs.existsSync(operationLockPath(pidFile)), true);
  } finally {
    release!();
  }
  assert.equal(fs.existsSync(operationLockPath(pidFile)), false);
});

test('startVm: start-lock contention preserves stale tracking metadata', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vm-'));
  const pidFile = path.join(dir, 'qemu.pid');
  const monitorSock = path.join(dir, 'qemu-monitor.sock');
  fs.writeFileSync(pidFile, `${process.pid}\n`);
  fs.writeFileSync(monitorSock, 'synthetic monitor placeholder');
  fs.writeFileSync(`${pidFile}.start.lock`, 'synthetic\n');

  const started = startVm({
    disk: path.join(dir, 'disk.qcow2'),
    sshPort: 29998,
    pidFile,
    monitorSock,
    credential: 'synthetic',
    graphics: 'none',
    kernelDir: kernelFixture(),
  });
  assert.equal(started, false);
  assert.equal(fs.readFileSync(pidFile, 'utf8'), `${process.pid}\n`);
  assert.equal(fs.readFileSync(monitorSock, 'utf8'), 'synthetic monitor placeholder');
  assert.equal(fs.existsSync(`${pidFile}.start.lock`), true);
  assert.equal(fs.existsSync(operationLockPath(pidFile)), false);
});

test('waitForShutdown: unresolved graceful shutdown never force-kills or removes tracking', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vm-shutdown-'));
  const pidFile = path.join(dir, 'qemu.pid');
  const monitorSock = path.join(dir, 'qemu-monitor.sock');
  fs.writeFileSync(pidFile, '4321\n');
  fs.writeFileSync(monitorSock, 'monitor\n');
  const running: VmStatus = {
    state: 'running', pid: 4321, detail: 'synthetic running guest',
    diskLock: 'held', stalePidfile: false,
  };

  setJsonMode(true);
  try {
    assert.equal(waitForShutdown(pidFile, monitorSock, undefined, {
      timeoutMs: 2, pollMs: 1, inspect: () => running,
    }), false);
  } finally {
    setJsonMode(false);
  }
  assert.equal(fs.readFileSync(pidFile, 'utf8'), '4321\n');
  assert.equal(fs.readFileSync(monitorSock, 'utf8'), 'monitor\n');
});
