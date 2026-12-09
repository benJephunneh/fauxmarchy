import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { displayHarness, normalizeHarness } from './agent-factory.js';
import { validatePreservationDestination } from './commands/agents.js';
import { recipeManifestChanges } from './commands/recipe.js';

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

test('recipe proposals: identify additions, replacements and removals', () => {
  const base = {
    format: 'fauxmarchy-shareable-recipe' as const,
    version: 2 as const,
    id: 'reviewer.recipe',
    name: 'Reviewer',
    entries: [{ area: 'software', key: 'shellcheck', value: '0.10', why: 'lint', verify: null, artifact: null }],
    artifacts: [],
    dependencies: [{ manager: 'pacman' as const, name: 'shellcheck', version: '0.10', scope: 'system' as const }],
    files: { configuration: [], skills: [], integrations: [], artifacts: [] },
    verify: [{ name: 'shellcheck', command: 'shellcheck --version' }],
  };
  const next = {
    ...base,
    dependencies: [{ manager: 'pacman' as const, name: 'shellcheck', version: '0.11', scope: 'system' as const }],
    entries: [],
    verify: [{ name: 'shellcheck', command: 'shellcheck --version && true' }],
    files: { configuration: [], skills: [], integrations: [{ source: 'integrations/reviewer.json', target: '~/.config/reviewer.json', sha256: 'a'.repeat(64) }], artifacts: [] },
  };
  const changes = recipeManifestChanges(base, next);
  assert.deepEqual(changes.additions, ['file integrations/reviewer.json → ~/.config/reviewer.json']);
  assert.deepEqual(changes.replacements, ['dependency pacman:shellcheck [system]', 'verification shellcheck']);
  assert.deepEqual(changes.removals, ['capability software.shellcheck']);
});
