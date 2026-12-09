import { spawnSync, spawn } from 'child_process';
import { fauxmarchyEnv } from './identity.js';

// Every connection into a guest uses the per-agent key injected at boot. There
// are no passwords anywhere, so BatchMode is on: a missing key fails fast
// instead of hanging on a password prompt in a non-interactive context.

let sshKey: string | undefined;

export function setSshKey(keyPath: string | undefined): void {
  sshKey = keyPath;
}

export function sshKeyArgs(): string[] {
  return sshKey ? ['-i', sshKey, '-o', 'IdentitiesOnly=yes'] : [];
}

// Built per call, never captured at import time: the key is set after the
// module loads, so a module-level constant would freeze an empty key list.
export function sshOpts(): string[] {
  const config = fauxmarchyEnv('SSH_CONFIG');
  return [
    ...(config ? ['-F', config] : []),
    ...sshKeyArgs(),
    '-o', 'StrictHostKeyChecking=no',
    '-o', 'UserKnownHostsFile=/dev/null',
    '-o', 'LogLevel=ERROR',
  ];
}

interface RunOptions {
  /** If true, suppress stdio output and return stdout as string */
  silent?: boolean;
  /** Timeout in milliseconds */
  timeout?: number;
  /**
   * Data to write to the remote command's stdin. Used for credentials, which are
   * installed from the pipe rather than copied into the guest's home on the way.
   */
  input?: string;
}

export function sshRun(
  port: number,
  user: string,
  command: string,
  opts: RunOptions = {},
): { ok: boolean; output: string } {
  const args = [
    ...sshOpts(), '-o', 'BatchMode=yes',
    '-p', String(port), `${user}@127.0.0.1`, command,
  ];
  const result = spawnSync('ssh', args, {
    stdio: opts.input !== undefined ? ['pipe', 'pipe', 'pipe'] : (opts.silent ? 'pipe' : 'inherit'),
    input: opts.input,
    timeout: opts.timeout,
    encoding: 'utf8',
  });
  return {
    ok: result.status === 0,
    output: (result.stdout ?? '') + (result.stderr ?? ''),
  };
}

/** Open an interactive SSH shell (inherits stdio). Allocates a PTY (-t). */
export function sshInteractive(port: number, user: string, command?: string): void {
  const args = [...sshOpts(), '-t', '-p', String(port), `${user}@127.0.0.1`];
  if (command) args.push(command);
  const child = spawn('ssh', args, { stdio: 'inherit' });
  child.on('exit', (code) => process.exit(code ?? 0));
}

export function scpTo(
  port: number,
  user: string,
  localPath: string,
  remotePath: string,
  opts: { recursive?: boolean; silent?: boolean } = {},
): boolean {
  const args = [
    ...sshOpts(),
    ...(opts.recursive ? ['-r'] : []),
    '-P', String(port),
    localPath,
    `${user}@127.0.0.1:${remotePath}`,
  ];
  const result = spawnSync('scp', args, {
    stdio: opts.silent ? 'pipe' : 'inherit',
  });
  return result.status === 0;
}

export function scpFrom(
  port: number,
  user: string,
  remotePath: string,
  localPath: string,
  opts: { recursive?: boolean; silent?: boolean } = {},
): boolean {
  const args = [
    ...sshOpts(),
    ...(opts.recursive ? ['-r'] : []),
    '-P', String(port),
    `${user}@127.0.0.1:${remotePath}`,
    localPath,
  ];
  const result = spawnSync('scp', args, {
    stdio: opts.silent ? 'pipe' : 'inherit',
  });
  return result.status === 0;
}

/** Wait until SSH is reachable, retrying up to maxAttempts times. */
export function waitForSsh(
  port: number,
  user: string,
  maxAttempts = 30,
  delaySec = 2,
): boolean {
  for (let i = 0; i < maxAttempts; i++) {
    const result = spawnSync('ssh', [
      ...sshOpts(), '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=2',
      '-p', String(port), `${user}@127.0.0.1`, 'true',
    ], { stdio: 'pipe', timeout: 5000 });
    if (result.status === 0) return true;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delaySec * 1000);
  }
  return false;
}
