import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { packRecipeDirectory, readDirectoryRecipe } from './recipe-format.js';

function recipeDirectory(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fauxmarchy-recipe-format-'));
  fs.mkdirSync(path.join(dir, 'skills', 'demo'), { recursive: true });
  const file = path.join(dir, 'skills', 'demo', 'SKILL.md');
  fs.writeFileSync(file, '# demo\n');
  const sha256 = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  fs.writeFileSync(path.join(dir, 'recipe.json'), JSON.stringify({
    format: 'fauxmarchy-shareable-recipe', version: 2, id: 'test.recipe', name: 'Test recipe', entries: [], artifacts: [], dependencies: [],
    files: { configuration: [], skills: [{ source: 'skills/demo/SKILL.md', target: '~/.codex/skills/demo/SKILL.md', sha256 }], integrations: [], artifacts: [] },
    verify: [{ name: 'skill', command: 'test -f ~/.codex/skills/demo/SKILL.md' }],
  }));
  return dir;
}

test('recipe directory: reads, packs, and retains exact file digests', () => {
  const directory = recipeDirectory();
  fs.mkdirSync(path.join(directory, '.git', 'objects'), { recursive: true });
  fs.writeFileSync(path.join(directory, '.git', 'config'), '[core]\nrepositoryformatversion = 0\n');
  fs.writeFileSync(path.join(directory, '.gitignore'), 'local-notes\n');
  fs.writeFileSync(path.join(directory, 'README.md'), '# exported recipe\n');
  const manifest = readDirectoryRecipe(directory);
  assert.equal(manifest.id, 'test.recipe');
  const archive = path.join(directory, 'recipe.tar.zst');
  const packed = packRecipeDirectory(directory, archive);
  assert.equal(packed.files?.skills[0].sha256, manifest.files?.skills[0].sha256);
  assert.ok(fs.statSync(archive).size > 0);
  assert.doesNotMatch(execFileSync('tar', ['--zstd', '--list', '--file', archive], { encoding: 'utf8' }), /\.git|README|gitignore/);
});

test('recipe directory: rejects a credential-shaped payload before packing', () => {
  const directory = recipeDirectory();
  const file = path.join(directory, 'skills', 'demo', 'SKILL.md');
  fs.writeFileSync(file, '-----BEGIN PRIVATE KEY-----\n');
  assert.throws(() => readDirectoryRecipe(directory), /credential-shaped|digest/);
});

test('verification of a named agent never creates a missing agent', () => {
  const directory = recipeDirectory();
  const agents = fs.mkdtempSync(path.join(os.tmpdir(), 'fauxmarchy-agents-'));
  const result = spawnSync(process.execPath, ['--import', 'tsx', 'src/index.ts', '--json', 'verify', directory, 'missing-agent'], {
    cwd: path.resolve(process.cwd()),
    env: { ...process.env, OPEN_COMPUTER_AGENTS_DIR: agents, OPEN_COMPUTER_SSH_CONFIG: '/dev/null' },
    encoding: 'utf8',
  });
  assert.notEqual(result.status, 0);
  assert.match(`${result.stdout}${result.stderr}`, /never creates an agent|not found/);
  assert.deepEqual(fs.readdirSync(agents), []);
});
