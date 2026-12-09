import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { spawnSync } from 'child_process';
import { Command } from 'commander';
import { VM_USER } from '../config.js';
import { agentExists, agentKeyPath, pidfilePath, readAgentJson } from '../registry.js';
import { isRunning } from '../vm.js';
import { setSshKey, sshOpts, waitForSsh } from '../ssh.js';
import { isJsonMode, jsonErr, jsonOk, info } from '../output.js';
import { createAgent } from '../agent-factory.js';
import { execUpCommand, syncStateTool } from './control.js';
import { packRecipeDirectory, readDirectoryRecipe, type RecipeManifest } from '../recipe-format.js';

function agentName(manifest: RecipeManifest, directory: string): string {
  const source = manifest.name || path.basename(path.resolve(directory));
  const name = source.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48);
  if (!name) throw new Error('recipe name cannot be converted into an agent name; pass an explicit name');
  return name;
}

function ensureRunning(name: string, opts: { graphics?: 'gl' | 'vnc' | 'none'; harness?: string }, create = true): ReturnType<typeof readAgentJson> {
  if (!agentExists(name) && !create) throw new Error(`Agent '${name}' not found; verification never creates agents.`);
  if (!agentExists(name)) {
    // createAgent always attaches a fresh home volume to the already provisioned
    // golden image. This keeps the recipe flow on the existing lifecycle path and
    // never creates a second provisioning implementation.
    createAgent(name, { harness: opts.harness ?? 'codex', graphics: opts.graphics });
  }
  const agent = readAgentJson(name);
  setSshKey(agentKeyPath(name));
  if (!isRunning(pidfilePath(name)) && !execUpCommand(name, { graphics: opts.graphics, dev: false })) {
    throw new Error(`Could not start '${name}'.`);
  }
  if (!waitForSsh(agent.ssh_port, VM_USER, 30, 2)) throw new Error(`Agent '${name}' did not become reachable over SSH.`);
  return agent;
}

function sshArgs(agent: ReturnType<typeof readAgentJson>, command: string): string[] {
  return [...sshOpts(), '-o', 'BatchMode=yes', '-p', String(agent.ssh_port), `${VM_USER}@127.0.0.1`, command];
}

function pack(directory: string): { archive: string; manifest: RecipeManifest } {
  const archive = path.join(os.tmpdir(), `fauxmarchy-operational-recipe-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.tar.zst`);
  try {
    const manifest = packRecipeDirectory(directory, archive);
    return { archive, manifest };
  } catch (error) {
    fs.rmSync(archive, { force: true });
    throw error;
  }
}

function sendArchive(agent: ReturnType<typeof readAgentJson>, command: string, archive: string): { status: number; output: string } {
  const input = fs.openSync(archive, 'r');
  try {
    const result = spawnSync('ssh', sshArgs(agent, command), { stdio: [input, 'pipe', 'pipe'], encoding: 'utf8' });
    return { status: result.status ?? 1, output: `${result.stdout ?? ''}${result.stderr ?? ''}` };
  } finally {
    fs.closeSync(input);
  }
}

export interface DirectoryInstallOptions {
  graphics?: 'gl' | 'vnc' | 'none';
  harness?: string;
  /** Permit a caller that just created the host record to install into it. */
  allowFreshExisting?: boolean;
  /** Refuse to create a missing target (canonical recipe apply/check paths). */
  createIfMissing?: boolean;
  /** Suppress the command result when a higher-level command owns the output. */
  report?: boolean;
}

export function installDirectory(directory: string, name: string | undefined, opts: DirectoryInstallOptions = {}): void {
  const manifest = readDirectoryRecipe(directory);
  const target = name ?? agentName(manifest, directory);
  const existed = agentExists(target);
  const agent = ensureRunning(target, opts, opts.createIfMissing !== false);
  if (!syncStateTool(target)) throw new Error(`Could not deploy the current state tool into '${target}'.`);
  let installedId: string | undefined;
  if (existed) {
    const status = spawnSync('ssh', sshArgs(agent, 'oc-state recipe status --json'), {
      stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8',
    });
    if ((status.status ?? 1) !== 0) throw new Error(`Could not inspect the installed recipe in '${target}'.`);
    const output = String(status.stdout || '').trim();
    let installed: { id?: string } | null = null;
    try { installed = output && output !== 'null' ? JSON.parse(output) : null; }
    catch { throw new Error(`Installed recipe status in '${target}' did not return JSON.`); }
    if (!installed?.id && !opts.allowFreshExisting) throw new Error(`Agent '${target}' has no installed operational recipe; refusing an implicit update. Choose a fresh name.`);
    if (installed?.id && installed.id !== manifest.id) throw new Error(`Agent '${target}' belongs to recipe '${installed.id}', not '${manifest.id}'; refusing to overwrite an unrelated agent.`);
    installedId = installed?.id;
  }
  const packed = pack(directory);
  // A freshly created host record is not an installed recipe. It must take
  // the guest's install path even though agent.json already exists.
  const operation = installedId ? 'update' : 'install';
  try {
    const installed = sendArchive(agent, `oc-state recipe ${operation}`, packed.archive);
    if (installed.status !== 0) throw new Error(`Could not ${operation} recipe into '${target}': ${installed.output.trim()}`);
    const verified = sendArchive(agent, 'oc-state recipe functional-verify --json', packed.archive);
    if (verified.status !== 0) throw new Error(`Recipe installed but functional verification failed in '${target}': ${verified.output.trim()}`);
    let functionality: unknown;
    try { functionality = JSON.parse(verified.output.trim()); } catch { throw new Error(`Recipe verification in '${target}' did not return JSON.`); }
    if (opts.report !== false) {
      if (isJsonMode()) jsonOk({ name: target, created: operation === 'install', recipe_id: manifest.id, archive_integrity: true, installed_functionality: functionality });
      else info(`${operation === 'update' ? 'Updated' : 'Installed'} recipe '${manifest.name}' (${manifest.id}) in '${target}'; guest functionality verified.`);
    }
  } finally {
    fs.rmSync(packed.archive, { force: true });
  }
}

export function verifyDirectory(directory: string, name?: string, opts: { graphics?: 'gl' | 'vnc' | 'none' } = {}): void {
  const packed = pack(directory);
  try {
    if (!name) {
      if (isJsonMode()) jsonOk({ archive_integrity: true, recipe_id: packed.manifest.id, entries: packed.manifest.entries.length });
      else info(`Recipe '${packed.manifest.name}' has valid archive integrity (${packed.manifest.id}).`);
      return;
    }
    const agent = ensureRunning(name, opts, false);
    if (!syncStateTool(name)) throw new Error(`Could not deploy the current state tool into '${name}'.`);
    const result = sendArchive(agent, 'oc-state recipe functional-verify --json', packed.archive);
    if (result.status !== 0) throw new Error(`Guest functionality verification failed: ${result.output.trim()}`);
    let functionality: unknown;
    try { functionality = JSON.parse(result.output.trim()); } catch { throw new Error('Guest functionality verification did not return JSON.'); }
    if (isJsonMode()) jsonOk({ archive_integrity: true, installed_functionality: functionality });
    else info(`Recipe archive integrity and installed functionality are valid in '${name}'.`);
  } finally {
    fs.rmSync(packed.archive, { force: true });
  }
}

export function registerInstallCommand(program: Command): void {
  program.command('install [directory] [name]', { hidden: true })
    .description('Create or update an agent from a version 2 recipe directory (defaults to .)')
    .option('--graphics <mode>', 'gl | vnc | none (otherwise use the saved instance preference)')
    .option('--harness <name>', 'Harness for a newly created agent', 'codex')
    .action((directory: string | undefined, name: string | undefined, opts: { graphics?: 'gl' | 'vnc' | 'none'; harness?: string }) => {
      try { installDirectory(directory ?? '.', name, opts); } catch (error) { jsonErr(error instanceof Error ? error.message : String(error)); }
    });

  program.command('verify <directory> [name]', { hidden: true })
    .description('Check recipe archive integrity, and optionally verify functionality in an installed guest')
    .action((directory: string, name?: string) => {
      try { verifyDirectory(directory, name); }
      catch (error) { jsonErr(error instanceof Error ? error.message : String(error)); }
    });
}
