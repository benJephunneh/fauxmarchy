import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';

function cli(...args: string[]) {
  return spawnSync(process.execPath, ['--import', 'tsx', 'src/index.ts', ...args], {
    cwd: path.resolve(process.cwd()),
    encoding: 'utf8',
    env: { ...process.env, OPEN_COMPUTER_SSH_CONFIG: '/dev/null' },
  });
}

test('offline help exposes the revised vocabulary without touching instance state', () => {
  const result = cli('--help');
  assert.equal(result.status, 0);
  assert.match(result.stdout, /Fauxmarchy — A computer for your agent/);
  assert.match(result.stdout, /create, -c/);
  assert.match(result.stdout, /load, -l/);
  assert.match(result.stdout, /unload, -u/);
  assert.doesNotMatch(result.stdout, /state\s+.*archive/i);
  assert.doesNotMatch(result.stdout, /Cross-platform CLI for open-computer/);
});

test('command-specific help documents persistent graphics and deferred update behavior', () => {
  const create = cli('help', 'create');
  assert.equal(create.status, 0);
  assert.match(create.stdout, /-g, --graphics MODE/);
  assert.match(create.stdout, /Bare creation is persistent but unloaded/);

  const update = cli('help', 'recipe', 'update');
  assert.equal(update.status, 0);
  assert.match(update.stdout, /deferred/);

  const nested = cli('recipe', '--help');
  assert.equal(nested.status, 0);
  assert.match(nested.stdout, /apply \[options\] <file> <name>/);
  assert.doesNotMatch(nested.stdout, /state export/);
});

test('version and help paths are offline', () => {
  const version = cli('--version');
  assert.equal(version.status, 0);
  assert.match(version.stdout, /^0\.2\.0\n$/);

  const alias = cli('-s', 'missing');
  assert.notEqual(alias.status, 0);
  assert.match(`${alias.stdout}${alias.stderr}`, /not found/i);
});
