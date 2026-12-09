/**
 * Where the AgentMail credential comes from, and where it is allowed to exist.
 *
 * The key is not baked and is not stored on any disk image. It lives on the host,
 * and `up` writes it into the guest's tmpfs at /run/fauxmarchy/agentmail.key, so:
 *
 *   - a rebake, a recreate or a lost system disk cannot take it away;
 *   - no copy of the guest's home volume, no archive, no image ever contains it;
 *   - at rest, in the guest, it does not exist at all.
 *
 * The backup copy in /etc from before this change is removed at the same time, so
 * there is one credential and not two.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { fauxmarchyEnv } from './identity.js';

/** Where a running guest reads it. tmpfs: gone when the machine stops. */
export const MAIL_KEY_GUEST_PATH = '/run/fauxmarchy/agentmail.key';

/** Where it used to live, and what a stale guest may still be reading. */
export const MAIL_KEY_LEGACY_PATH = '/etc/fauxmarchy/agentmail.key';

export function mailKeySource(env: NodeJS.ProcessEnv = process.env, home = os.homedir()): string | null {
  const explicit = (fauxmarchyEnv('AGENTMAIL_KEY', env) || '').trim();
  if (explicit) return explicit;
  const conventional = path.join(home, '.agentmail.key');
  return fs.existsSync(conventional) ? conventional : null;
}

/**
 * A credential is one line of printable text. Anything else is a truncated
 * download, a pasted console transcript, or a file that is not a key at all — and
 * each of those would otherwise reach the guest and fail as an authentication
 * error that says nothing about the real problem.
 */
export function isPlausibleKey(text: string): boolean {
  if (!text) return false;
  if (text.length < 24 || text.length > 512) return false;
  if (/\s/.test(text.trim())) return false;
  return /^[\x21-\x7e]+$/.test(text.trim());
}

/**
 * Read from stdin rather than a copied file, so the key never lands in the guest's
 * home directory on the way to its destination.
 */
export function installMailKeyCommand(user = 'omarchy'): string {
  return (
    `sudo install -D -m 0440 -o root -g ${user} /dev/stdin ${MAIL_KEY_GUEST_PATH}` +
    ` && sudo rm -f ${MAIL_KEY_LEGACY_PATH}`
  );
}
