import * as path from 'path';
import * as fs from 'fs';

// This fork targets one thing: an Omarchy guest on a Linux/KVM host. The
// upstream matrix (macOS HVF, Windows WHPX, aarch64 guests, EFI pflash, a
// bundled QEMU) is deliberately gone — the guest image boots its own kernel
// directly, so no bootloader or firmware is involved.
export const ROOT = path.resolve(__dirname, '..', '..');

// ── Where the golden image and the agent overlays live ───────────────────────

export const BASE_DIR =
  process.env.OPEN_COMPUTER_BASE_DIR ?? path.join(ROOT, 'master', 'base_image');
export const UNPACKED_DIR =
  process.env.OPEN_COMPUTER_UNPACKED_DIR ?? path.join(ROOT, 'master', 'unpacked');
export const AGENTS_DIR =
  process.env.OPEN_COMPUTER_AGENTS_DIR ?? path.join(ROOT, 'agents');

export const SETUP_DIR = path.join(ROOT, 'master', 'setup');
export const SERVICE_DIR = path.join(ROOT, 'services');

export const BASE_DISK = path.join(BASE_DIR, 'base.qcow2');

// The agent's own volume: /home lives here, so a rebake can replace the system
// disk underneath it without taking the login or the files with it.
export const HOME_DISK_SIZE = process.env.OPEN_COMPUTER_HOME_DISK_SIZE ?? '16G';
export const HOME_DISK_LABEL = 'oc-home';
/** Records what was downloaded: version, sha256, and the unpacked kernel files. */
export const BASE_MANIFEST = path.join(BASE_DIR, 'base.json');

export const KERNEL_FILES = ['vmlinuz', 'initrd', 'cmdline'] as const;

// ── Guest image source ───────────────────────────────────────────────────────
// Omarchy publishes a preinstalled qcow2 per release next to the ISO, plus an
// `unpacked/` folder holding the kernel, initramfs and cmdline that image
// boots with. Downloading that beats installing the ISO through a VNC console.

export const OMARCHY_CHANNEL = process.env.OPEN_COMPUTER_CHANNEL ?? 'stable';
export const OMARCHY_MANIFEST_URL =
  `https://nightly.omarchy.org/${OMARCHY_CHANNEL}/latest.json`;

// `latest.json` moves: it pointed at build 494 the day build 479 was baked, so a
// fresh install would have pulled a different guest than the one this fork was
// developed and tested against. The pin lives in the repo instead — a version,
// a URL and a sha256 — and `base fetch` uses it by default. Updating the guest
// means editing master/image.json on purpose, not waiting to be surprised.
export const PINNED_IMAGE_MANIFEST = path.join(ROOT, 'master', 'image.json');

// ── VM shape ─────────────────────────────────────────────────────────────────

export const CPUS = 4;
export const RAM = '6G';
export const DISK_SIZE = '40G';

// The published Omarchy image ships this account. Provisioning keeps it, so
// every path in the service layer matches what the image already has.
export const VM_USER = 'omarchy';
export const VM_HOME = `/home/${VM_USER}`;
// The published image creates omarchy as uid 1000; XDG_RUNTIME_DIR follows it.
export const VM_UID = 1000;
export const VM_AGENT_ENV = `${VM_HOME}/agent.env`;

// ── Port allocation ──────────────────────────────────────────────────────────

export const SSH_PORT_BASE = 2222;
export const VNC_DISPLAY_BASE = 10;
export const APP_PORT_BASE = 9800;

/**
 * Extra guest ports to expose on host loopback, from
 * `OPEN_COMPUTER_FORWARDS="<hostPort>:<guestPort>,..."` — e.g. `3000:3000` to
 * reach a dev server running inside the guest. Same mechanism as the SSH and
 * desktop forwards below (QEMU user-networking hostfwd, bound to 127.0.0.1);
 * this knob exists so a guest service can be reached without an SSH tunnel.
 *
 * Nothing here knows what runs on those ports: the fork stays about the guest,
 * and whatever the user installs in it is theirs to wire up.
 */
export function parseForwards(raw: string | undefined): Array<{ host: number; guest: number }> {
  if (raw === undefined || raw.trim() === '') return [];
  const forwards: Array<{ host: number; guest: number }> = [];
  const taken = new Set<number>();
  for (const entry of raw.split(',')) {
    const match = /^(\d{1,5}):(\d{1,5})$/.exec(entry.trim());
    if (match === null) {
      if (entry.trim() !== '') {
        console.warn(`OPEN_COMPUTER_FORWARDS: ignoring "${entry.trim()}" (expected <hostPort>:<guestPort>)`);
      }
      continue;
    }
    const host = Number(match[1]);
    const guest = Number(match[2]);
    if (host < 1 || host > 65535 || guest < 1 || guest > 65535) {
      console.warn(`OPEN_COMPUTER_FORWARDS: ignoring "${entry.trim()}" (ports must be 1-65535)`);
      continue;
    }
    if (taken.has(host)) {
      console.warn(`OPEN_COMPUTER_FORWARDS: ignoring "${entry.trim()}" (host port ${host} already forwarded)`);
      continue;
    }
    taken.add(host);
    forwards.push({ host, guest });
  }
  return forwards;
}

export const EXTRA_FORWARDS = parseForwards(process.env.OPEN_COMPUTER_FORWARDS);

// ── Graphics ─────────────────────────────────────────────────────────────────
// virgl is mandatory for a working Hyprland guest: plain virtio-gpu scans out
// black and deadlocks wlr-screencopy. Failing loudly beats a black desktop.

export const RENDER_NODE =
  process.env.OPEN_COMPUTER_RENDER_NODE ?? '/dev/dri/renderD128';

export function renderNodeAvailable(node: string = RENDER_NODE): boolean {
  return fs.existsSync(node);
}

export function resolveQemuBinary(): string {
  return 'qemu-system-x86_64';
}

export function resolveQemuImgBinary(): string {
  return 'qemu-img';
}

export function kernelPath(file: (typeof KERNEL_FILES)[number], dir: string = UNPACKED_DIR): string {
  return path.join(dir, file);
}

export function kernelFilesPresent(dir: string = UNPACKED_DIR): boolean {
  return KERNEL_FILES.every((f) => {
    try {
      return fs.statSync(kernelPath(f, dir)).size > 0;
    } catch {
      return false;
    }
  });
}
