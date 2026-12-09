import * as fs from 'fs';

/**
 * Read one human confirmation without making a mutating command infer consent
 * from an absent stdin stream.  /dev/tty keeps an interactive command usable
 * when a caller pipes unrelated data through stdin; CI and scripts can still
 * provide an answer on stdin when no controlling terminal exists.
 */
export function confirm(question: string): boolean {
  return /^(?:y|yes)$/i.test(readLine(question).trim());
}

export function readLine(question: string, suffix = ' [y/N] '): string {
  process.stdout.write(`${question}${suffix}`);
  let fd = 0;
  let close = false;
  try {
    fd = fs.openSync('/dev/tty', 'r');
    close = true;
  } catch {
    // A non-interactive caller may still supply one line on stdin.
  }

  const input = Buffer.alloc(1);
  let answer = '';
  try {
    while (true) {
      const count = fs.readSync(fd, input, 0, 1, null);
      if (count === 0) break;
      const char = input.toString('utf8', 0, count);
      if (char === '\n' || char === '\r') break;
      answer += char;
    }
  } finally {
    if (close) fs.closeSync(fd);
  }
  process.stdout.write('\n');
  return answer;
}

export function requireConfirmation(question: string, yes: boolean): void {
  if (yes) return;
  if (!confirm(question)) throw new Error('Operation cancelled. No changes made.');
}
