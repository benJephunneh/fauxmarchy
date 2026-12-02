// Home-volume sizing: what the guest was given, what it is using, and resizing.
//
// Two sources of truth, deliberately kept separate: the capacity comes from the
// qcow2 image on the host (qemu-img), the used space only exists inside a running
// guest (df). A stopped agent therefore reports capacity and no usage rather than
// inventing a number.
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import { sshRun } from './ssh.js';

const UNITS: Record<string, number> = {
  K: 1024,
  M: 1024 * 1024,
  G: 1024 * 1024 * 1024,
  T: 1024 * 1024 * 1024 * 1024,
};

/** `24G`, `512M`, `+1G`, `-1G`. A bare number is GiB, matching the CLI's own flags. */
export function parseSize(spec: string, current: number): number {
  const match = /^([+-])?(\d+(?:\.\d+)?)([KMGT])?$/i.exec(String(spec).trim());
  if (match === null) throw new Error(`invalid size '${spec}' (use 24G, +1G or -1G)`);
  const sign = match[1] ?? '';
  const value = Number(match[2]);
  const unit = (match[3] ?? 'G').toUpperCase();
  const bytes = Math.round(value * UNITS[unit]);
  if (sign === '+') return current + bytes;
  if (sign === '-') return current - bytes;
  return bytes;
}

/** The image's virtual size — what the guest sees as its disk.
 *
 * `-U` (force share) is required: a running agent holds a write lock on its home
 * volume, and without it qemu-img refuses to open the file at all — which would
 * report "unknown capacity" for exactly the agents that are running. */
export function imageSize(file: string): number | null {
  if (!fs.existsSync(file)) return null;
  const result = spawnSync('qemu-img', ['info', '-U', '--output=json', file], { encoding: 'utf8' });
  if (result.status !== 0) return null;
  try {
    const info = JSON.parse(result.stdout) as Record<string, number>;
    const size = info['virtual-size'] ?? info.virtual_size;
    return typeof size === 'number' ? size : null;
  } catch {
    return null;
  }
}

/** Used bytes of /home inside a running guest, or null when it cannot answer. */
export function homeUsed(port: number, user: string): number | null {
  const { ok, output } = sshRun(port, user, 'df -B1 --output=used /home | tail -1', { silent: true });
  if (!ok) return null;
  const used = Number(String(output).trim());
  return Number.isFinite(used) ? used : null;
}

export function usedPercent(used: number | null, capacity: number | null): number | null {
  if (used === null || capacity === null || capacity <= 0) return null;
  return Math.round((used / capacity) * 100);
}

export function gib(bytes: number): string {
  return (bytes / UNITS.G).toFixed(1);
}
