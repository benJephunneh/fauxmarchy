import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  mailKeySource, isPlausibleKey, installMailKeyCommand,
  MAIL_KEY_GUEST_PATH, MAIL_KEY_LEGACY_PATH,
} from './mailkey.js';

function tmpHome(files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fx-mailkey-'));
  for (const [name, content] of Object.entries(files)) {
    fs.writeFileSync(path.join(dir, name), content);
  }
  return dir;
}

// The credential must survive a rebake without ever living on a disk image, so the
// source of truth is the host and the guest copy is on tmpfs.

test('mailkey: the conventional host file is found', () => {
  const home = tmpHome({ '.agentmail.key': 'am_us_0123456789abcdefghijklmnop\n' });
  assert.equal(mailKeySource({}, home), path.join(home, '.agentmail.key'));
});

test('mailkey: an explicit env path wins over the conventional one', () => {
  const home = tmpHome({ '.agentmail.key': 'am_us_conventional_key_value_here\n' });
  assert.equal(mailKeySource({ OPEN_COMPUTER_AGENTMAIL_KEY: '/somewhere/else.key' }, home), '/somewhere/else.key');
});

test('mailkey: no key on the host is reported as absent, not guessed', () => {
  const home = tmpHome({});
  assert.equal(mailKeySource({}, home), null);
  assert.equal(mailKeySource({ OPEN_COMPUTER_AGENTMAIL_KEY: '   ' }, home), null);
});

test('mailkey: a plausible key is one line of printable text', () => {
  assert.ok(isPlausibleKey('am_us_0123456789abcdefghijklmnop'));
});

test('mailkey: truncated, multi-line or pasted transcripts are refused', () => {
  assert.equal(isPlausibleKey(''), false);
  assert.equal(isPlausibleKey('am_us_short'), false);
  assert.equal(isPlausibleKey('am_us_0123456789abcdefghijklmn\nam_us_0123456789abcdefghijklmn'), false);
  assert.equal(isPlausibleKey('Settings → API Keys → Create New API Key am_foo_bar_baz'), false);
  assert.equal(isPlausibleKey('x'.repeat(600)), false);
});

test('mailkey: the install lands on tmpfs and clears the old /etc copy', () => {
  const cmd = installMailKeyCommand('omarchy');
  assert.ok(cmd.includes(MAIL_KEY_GUEST_PATH));
  assert.ok(cmd.includes(`rm -f ${MAIL_KEY_LEGACY_PATH}`));
  assert.ok(cmd.includes('/dev/stdin'), 'reads stdin so the key is never written to the home directory');
  assert.ok(cmd.startsWith('sudo install -D -m 0440 -o root -g omarchy'));
});
