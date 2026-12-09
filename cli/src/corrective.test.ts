import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { displayHarness, normalizeHarness } from './agent-factory.js';
import { validatePreservationDestination } from './commands/agents.js';

test('harness compatibility: native is the public spelling and omarchy remains the guest spelling', () => {
  assert.equal(normalizeHarness('native'), 'omarchy');
  assert.equal(normalizeHarness('omarchy'), 'omarchy');
  assert.equal(displayHarness('omarchy'), 'Omarchy native');
  assert.equal(displayHarness('codex'), 'codex');
});

test('preservation preflight: rejects instance paths, non-empty destinations and symlink traversal', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fauxmarchy-preservation-'));
  const instance = path.join(root, 'agent');
  const outside = path.join(root, 'outside');
  fs.mkdirSync(instance, { recursive: true });
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'unrelated.txt'), 'do not overwrite');

  assert.throws(
    () => validatePreservationDestination(path.join(instance, 'recipe'), 'Recipe preservation destination', instance),
    /inside the instance directory/,
  );
  assert.throws(
    () => validatePreservationDestination(outside, 'Home preservation destination'),
    /non-empty/,
  );

  const link = path.join(root, 'link');
  fs.symlinkSync(outside, link, 'dir');
  assert.throws(
    () => validatePreservationDestination(path.join(link, 'archive'), 'Home preservation destination'),
    /symbolic link/,
  );
});
