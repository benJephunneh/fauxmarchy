import * as fs from 'fs';
import * as path from 'path';
import { spawnSync } from 'child_process';
import { BASE_DISK, DISK_SIZE, HOME_DISK_SIZE } from './config.js';
import {
  agentDir, agentExists, agentKeyPath, agentEnvPath, updateAgentJson,
  nextIndex, writeAgentJson,
} from './registry.js';
import { qemuImgCreate, qemuImgCreateHome } from './vm.js';
import { jsonErr } from './output.js';
import type { Graphics } from './vm.js';

const HARNESS_NAMES = ['pi', 'hermes', 'codex', 'omarchy'];

/** `native` is the public name; `omarchy` remains the guest/config spelling. */
export function normalizeHarness(value: string): string {
  return value === 'native' ? 'omarchy' : value;
}

export function displayHarness(value: string | undefined): string {
  const normalized = normalizeHarness(value ?? 'pi');
  return normalized === 'omarchy' ? 'Omarchy native' : normalized;
}

function createAgentKey(dir: string): void {
  const key = `${dir}/id_ed25519`;
  if (fs.existsSync(key)) return;
  const result = spawnSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', 'agent', '-f', key]);
  if (result.status !== 0) jsonErr('ssh-keygen failed while creating the agent key.');
}

function writeHarnessEnv(name: string, harness: string): void {
  const file = agentEnvPath(name);
  let lines: string[] = [];
  if (fs.existsSync(file)) {
    lines = fs.readFileSync(file, 'utf8').split('\n').filter((line) => !line.startsWith('AGENT_HARNESS='));
  }
  while (lines.length && lines[lines.length - 1] === '') lines.pop();
  lines.push(`AGENT_HARNESS=${normalizeHarness(harness)}`);
  fs.writeFileSync(file, lines.join('\n') + '\n', { mode: 0o600 });
}

export interface CreateOptions {
  graphics?: Graphics;
  harness?: string;
  home?: string;
  homeRef?: string;
}

/** Create the host-side instance records and disks, without booting the guest. */
export function createAgent(name: string, opts: CreateOptions = {}) {
  if (!/^[a-zA-Z0-9_-]+$/.test(name)) jsonErr('Invalid name. Use alphanumeric, dash, underscore.');
  if (agentExists(name)) jsonErr(`Agent '${name}' already exists.`);
  if (!fs.existsSync(BASE_DISK)) jsonErr("No base image found. Run 'fauxmarchy image fetch' first.");

  const dir = agentDir(name);
  const index = nextIndex();
  fs.mkdirSync(dir, { recursive: true });
  const harness = normalizeHarness(opts.harness ?? 'codex');
  if (!HARNESS_NAMES.includes(harness)) jsonErr(`Unknown harness '${opts.harness}'. Choose one of: native, pi, hermes, codex (omarchy is retained as a legacy alias).`);

  if (!qemuImgCreate(`${dir}/disk.qcow2`, BASE_DISK, DISK_SIZE)) jsonErr('qemu-img create failed (overlay not created).');
  const homeDisk = `${dir}/home.qcow2`;
  if (opts.homeRef) {
    if (!fs.existsSync(opts.homeRef)) jsonErr(`Home volume not found: ${opts.homeRef}`);
  } else if (opts.home) {
    if (!fs.existsSync(opts.home)) jsonErr(`Home volume not found: ${opts.home}`);
    fs.copyFileSync(opts.home, homeDisk);
  } else if (!fs.existsSync(homeDisk)) {
    if (!qemuImgCreateHome(homeDisk, HOME_DISK_SIZE)) jsonErr('Could not create the home volume (qemu-img/mkfs failed).');
  }

  createAgentKey(dir);
  let agent = writeAgentJson(name, index, harness, opts.graphics ?? 'gl');
  if (opts.homeRef) agent = updateAgentJson(name, { home_disk: path.resolve(opts.homeRef) });
  writeHarnessEnv(name, harness);
  return agent;
}

export { HARNESS_NAMES, writeHarnessEnv };
