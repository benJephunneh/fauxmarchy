/**
 * Where the broker token comes from, and where it is allowed to exist.
 *
 * Same rule as the mail key: the token lives on the host and `up` writes it into
 * the guest's tmpfs at /run/fauxmarchy/vault.token. A rebake cannot take it away,
 * no home-volume copy or archive contains it, and at rest in the guest it does not
 * exist.
 *
 * The broker's *approval* socket is a unix socket in the user's home on the host,
 * so this token authorizes asking and redeeming — never approving. That separation
 * is structural: the guest has no path to the socket.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { randomBytes } from 'crypto';

/** Where a running guest reads it. tmpfs: gone when the machine stops. */
export const VAULT_TOKEN_GUEST_PATH = '/run/fauxmarchy/vault.token';

/** The port the broker listens on, on the host's loopback (guest sees 10.0.2.2). */
export const VAULT_BROKER_PORT = 7788;

export function vaultTokenSource(env: NodeJS.ProcessEnv = process.env, home = os.homedir()): string | null {
  const explicit = (env.FX_VAULT_TOKEN || '').trim();
  if (explicit) return explicit;
  const conventional = path.join(home, '.config/fauxmarchy/vault.token');
  return fs.existsSync(conventional) ? conventional : null;
}

/**
 * A token is one line of printable text, long enough to be worth having. Anything
 * else is a truncated copy or a pasted transcript, and would reach the guest as an
 * authentication failure that says nothing about the real problem.
 */
export function isPlausibleToken(text: string): boolean {
  if (!text) return false;
  if (text.length < 24 || text.length > 512) return false;
  if (/\s/.test(text.trim())) return false;
  return /^[\x21-\x7e]+$/.test(text.trim());
}

export function installVaultTokenCommand(user = 'omarchy'): string {
  return `sudo install -D -m 0440 -o root -g ${user} /dev/stdin ${VAULT_TOKEN_GUEST_PATH}`;
}

/** A token that does not exist yet, for a host that has never run the broker. */
export function generateToken(): string {
  return randomBytes(32).toString('base64');
}
