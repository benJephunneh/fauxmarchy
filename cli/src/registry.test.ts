import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { retargetAgentJson, renameAgent, type AgentJson } from './registry.js';

// agent.json holds absolute paths that name the agent directory, so a rename
// that moves the directory without rewriting them boots a machine pointing at
// files that no longer exist. These tests pin both halves of that.

function agentsRoot(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'oc-agents-'));
}

function writeAgent(base: string, name: string, index = 0): AgentJson {
  const dir = path.join(base, name);
  fs.mkdirSync(dir, { recursive: true });
  const agent: AgentJson = {
    name,
    index,
    harness: 'codex',
    ssh_port: 2222 + index,
    vnc_display: 10 + index,
    vnc_port: 5910 + index,
    app_port: 9800 + index,
    disk: path.join(dir, 'disk.qcow2'),
    home_disk: path.join(dir, 'home.qcow2'),
    ssh_key: path.join(dir, 'id_ed25519'),
    created: '2026-01-01T00:00:00Z',
  };
  fs.writeFileSync(path.join(dir, 'agent.json'), JSON.stringify(agent, null, 2) + '\n');
  fs.writeFileSync(agent.home_disk as string, 'home');
  fs.writeFileSync(agent.ssh_key, 'key');
  return agent;
}

test('retargetAgentJson: paths follow the directory, the name follows it too', () => {
  const before = {
    name: 'agent',
    index: 2,
    ssh_port: 2224,
    vnc_display: 12,
    vnc_port: 5912,
    app_port: 9802,
    graphics: 'vnc',
    disk: '/a/agent/disk.qcow2',
    home_disk: '/a/agent/home.qcow2',
    ssh_key: '/a/agent/id_ed25519',
    created: '2026-01-01T00:00:00Z',
  } as AgentJson;
  const after = retargetAgentJson(before, '/b/bb');
  assert.deepEqual(after, {
    ...before,
    name: 'bb',
    disk: '/b/bb/disk.qcow2',
    home_disk: '/b/bb/home.qcow2',
    ssh_key: '/b/bb/id_ed25519',
  });
  // Ports and index are allocation history, not paths: they must not move.
  assert.equal(after.index, 2);
  assert.equal(after.app_port, 9802);
  assert.equal(after.ssh_port, 2224);
  assert.equal(after.graphics, 'vnc', 'the saved graphics preference follows the instance');
});

test('retargetAgentJson: an agent from before the home split keeps no home path', () => {
  const before = {
    name: 'old',
    index: 0,
    ssh_port: 2222,
    vnc_display: 10,
    vnc_port: 5910,
    app_port: 9800,
    disk: '/a/old/disk.qcow2',
    ssh_key: '/a/old/id_ed25519',
    created: '2026-01-01T00:00:00Z',
  } as AgentJson;
  const after = retargetAgentJson(before, '/b/new');
  assert.equal(after.home_disk, undefined, 'no home volume is invented by a rename');
  assert.equal(after.disk, '/b/new/disk.qcow2');
});

test('renameAgent: moves the directory, rewrites the record, keeps the disks', () => {
  const base = agentsRoot();
  writeAgent(base, 'agent');

  const renamed = renameAgent('agent', 'bb', base);
  assert.equal(renamed.name, 'bb');
  assert.equal(renamed.disk, path.join(base, 'bb', 'disk.qcow2'));
  assert.ok(!fs.existsSync(path.join(base, 'agent')), 'old directory is gone');
  assert.ok(fs.existsSync(path.join(base, 'bb', 'home.qcow2')), 'home volume moved with it');
  assert.ok(fs.existsSync(path.join(base, 'bb', 'id_ed25519')));

  const onDisk = JSON.parse(fs.readFileSync(path.join(base, 'bb', 'agent.json'), 'utf8')) as AgentJson;
  assert.equal(onDisk.name, 'bb');
  assert.equal(onDisk.disk, path.join(base, 'bb', 'disk.qcow2'));
  assert.equal(onDisk.home_disk, path.join(base, 'bb', 'home.qcow2'));
  assert.equal(onDisk.ssh_key, path.join(base, 'bb', 'id_ed25519'));
});

test('renameAgent: refuses a missing source, a taken target and a bad name', () => {
  const base = agentsRoot();
  writeAgent(base, 'agent');
  writeAgent(base, 'taken', 1);

  assert.throws(() => renameAgent('nope', 'other', base), /not found/);
  assert.throws(() => renameAgent('agent', 'taken', base), /already exists/);
  assert.throws(() => renameAgent('agent', 'has space', base), /Invalid name/);
  assert.throws(() => renameAgent('bad/name', 'other', base), /Invalid name/);
  // Nothing moved on any of the refusals.
  assert.ok(fs.existsSync(path.join(base, 'agent', 'agent.json')));
  assert.ok(fs.existsSync(path.join(base, 'taken', 'agent.json')));
});
