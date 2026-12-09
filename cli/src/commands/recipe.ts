import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { spawnSync } from 'child_process';
import { Command } from 'commander';
import { VM_USER } from '../config.js';
import { agentExists, agentKeyPath, pidfilePath, monitorSockPath, readAgentJson } from '../registry.js';
import { isJsonMode, jsonErr, jsonOk, info } from '../output.js';
import { requireConfirmation } from '../confirm.js';
import { setSshKey, sshOpts, waitForSsh } from '../ssh.js';
import { packRecipeDirectory, readDirectoryRecipe, verifyRecipeArchive, type RecipeManifest } from '../recipe-format.js';
import { installDirectory, verifyDirectory } from './install.js';
import { execUpCommand, syncStateTool } from './control.js';
import { inspectVm } from '../vm.js';

function prepare(name: string): ReturnType<typeof readAgentJson> {
  if (!agentExists(name)) jsonErr(`Agent '${name}' not found.`);
  setSshKey(agentKeyPath(name));
  const agent = readAgentJson(name);
  if (!waitForSsh(agent.ssh_port, VM_USER, 1, 1)) jsonErr(`Agent '${name}' is not reachable; recipe operations require a running guest.`);
  return agent;
}

function sshArgs(agent: ReturnType<typeof readAgentJson>, command: string): string[] {
  return [...sshOpts(), '-o', 'BatchMode=yes', '-p', String(agent.ssh_port), `${VM_USER}@127.0.0.1`, command];
}

function exportRemote(agent: ReturnType<typeof readAgentJson>, outputPath: string | undefined, refuseExisting = false): number {
  if (outputPath && refuseExisting && fs.existsSync(outputPath)) jsonErr(`Refusing to overwrite existing recipe '${outputPath}'.`);
  let fd: number | undefined;
  try {
    if (outputPath) fd = fs.openSync(outputPath, refuseExisting ? 'wx' : 'w', 0o600);
    const result = spawnSync('ssh', sshArgs(agent, 'oc-state recipe export'), {
      stdio: ['ignore', fd ?? 'inherit', 'inherit'],
    });
    return result.status ?? 1;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function remoteRecipeStatus(agent: ReturnType<typeof readAgentJson>): { id: string; name?: string } | null {
  const result = spawnSync('ssh', sshArgs(agent, 'oc-state recipe status --json'), {
    stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8',
  });
  if ((result.status ?? 1) !== 0) jsonErr(`Could not inspect the installed recipe in '${agent.name}'.`);
  const output = String(result.stdout || '').trim();
  if (!output || output === 'null') return null;
  try {
    const status = JSON.parse(output);
    if (!status || typeof status.id !== 'string') jsonErr(`Installed recipe status in '${agent.name}' is invalid.`);
    return status;
  } catch {
    jsonErr(`Installed recipe status in '${agent.name}' did not return JSON.`);
  }
}

function requireRecipeOwner(agent: ReturnType<typeof readAgentJson>, manifest: RecipeManifest): void {
  if (manifest.version !== 2) return;
  const installed = remoteRecipeStatus(agent);
  if (!installed) jsonErr(`Agent '${agent.name}' has no installed operational recipe; refusing an implicit update. Choose a fresh name or install explicitly into a fresh agent.`);
  if (installed.id !== manifest.id) jsonErr(`Agent '${agent.name}' belongs to recipe '${installed.id}', not '${manifest.id}'; refusing to overwrite an unrelated agent.`);
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

interface StagedRecipe {
  root: string;
  materialized: string;
  manifest: RecipeManifest;
}

function stageOperationalDirectory(agent: ReturnType<typeof readAgentJson>, draftName?: string): StagedRecipe {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fauxmarchy-recipe-export-'));
  const archive = path.join(root, 'recipe.tar.zst');
  let fd: number | undefined;
  try {
    fd = fs.openSync(archive, 'wx', 0o600);
    const command = `oc-state recipe export-directory${draftName ? ` --name ${shellQuote(draftName)}` : ''}`;
    const result = spawnSync('ssh', sshArgs(agent, command), {
      stdio: ['ignore', fd, 'inherit'],
    });
    if ((result.status ?? 1) !== 0) throw new Error(`Could not export an operational recipe from '${agent.name}'.`);
    fs.closeSync(fd);
    fd = undefined;
    const manifest = verifyRecipeArchive(archive);
    if (manifest.version !== 2) throw new Error(`Agent '${agent.name}' exported a legacy recipe; an operational directory recipe is required.`);
    const materialized = path.join(root, 'recipe');
    fs.mkdirSync(materialized, { mode: 0o700 });
    const extract = spawnSync('tar', [
      '--zstd', '--extract', '--file', archive, '--directory', materialized,
      '--no-same-owner', '--no-same-permissions', '--no-overwrite-dir',
    ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    if (extract.status !== 0) throw new Error(`Could not materialise the operational recipe directory: ${String(extract.stderr || 'tar failed').trim()}`);
    return { root, materialized, manifest: readDirectoryRecipe(materialized) };
  } catch (error) {
    if (fd !== undefined) fs.closeSync(fd);
    fs.rmSync(root, { recursive: true, force: true });
    throw error;
  }
}

function materializedFiles(directory: string): string[] {
  const result: string[] = [];
  function walk(current: string, relative: string): void {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const rel = relative ? `${relative}/${entry.name}` : entry.name;
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) walk(full, rel);
      else if (entry.isFile()) result.push(rel);
    }
  }
  walk(directory, '');
  return result;
}

function assertRecipeDestination(destination: string, refuseExisting: boolean): RecipeManifest | undefined {
  const absolute = path.resolve(destination);
  const parsed = path.parse(absolute);
  let current = parsed.root;
  for (const component of absolute.slice(parsed.root.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, component);
    try {
      if (fs.lstatSync(current).isSymbolicLink()) throw new Error(`Recipe destination cannot pass through symbolic link '${current}'.`);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  let existing: RecipeManifest | undefined;
  if (fs.existsSync(destination)) {
    if (!fs.lstatSync(destination).isDirectory()) throw new Error(`Recipe destination is not a directory: ${destination}`);
    if (fs.readdirSync(destination).length) {
      if (refuseExisting) throw new Error(`Refusing to overwrite non-empty recipe directory '${destination}'.`);
      try {
        existing = readDirectoryRecipe(destination);
      } catch (error) {
        throw new Error(`Recipe directory '${destination}' cannot be refreshed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  } else {
    fs.mkdirSync(destination, { recursive: true, mode: 0o700 });
  }
  return existing;
}

function applyStagedRecipe(staged: StagedRecipe, destination: string, refuseExisting: boolean): void {
  const existing = assertRecipeDestination(destination, refuseExisting);
  if (existing && existing.id !== staged.manifest.id) {
    throw new Error(`Recipe directory '${destination}' belongs to '${existing.id}', not '${staged.manifest.id}'; refusing to overwrite an unrelated recipe.`);
  }

  // A checked-out recipe repository may contain README, CI, or other unrelated
  // files. Only paths already owned by this recipe may be replaced during a
  // revision; a newly selected capability must not silently overwrite them.
  if (existing) {
    const owned = new Set<string>(['recipe.json']);
    for (const kind of ['configuration', 'skills', 'integrations', 'artifacts'] as const) {
      for (const file of existing.files?.[kind] ?? []) owned.add(file.source);
    }
    for (const hash of existing.artifacts) owned.add(`blobs/${hash}`);
    for (const file of materializedFiles(staged.materialized)) {
      if (fs.existsSync(path.join(destination, file)) && !owned.has(file)) {
        throw new Error(`Recipe export would overwrite an unrelated file '${path.join(destination, file)}'; choose a fresh destination or reconcile it first.`);
      }
    }
    for (const kind of ['configuration', 'skills', 'integrations', 'artifacts'] as const) {
      for (const file of existing.files?.[kind] ?? []) fs.rmSync(path.join(destination, file.source), { force: true });
    }
    for (const hash of existing.artifacts) fs.rmSync(path.join(destination, 'blobs', hash), { force: true });
  }
  fs.cpSync(staged.materialized, destination, { recursive: true, force: true });
  readDirectoryRecipe(destination);
}

export function exportOperationalDirectory(agent: ReturnType<typeof readAgentJson>, destination: string, refuseExisting: boolean, draftName?: string): void {
  let staged: StagedRecipe;
  staged = stageOperationalDirectory(agent, draftName);
  let failure: unknown;
  try {
    applyStagedRecipe(staged!, destination, refuseExisting);
  } catch (error) {
    failure = error;
  } finally {
    fs.rmSync(staged!.root, { recursive: true, force: true });
  }
  if (failure) throw failure;
}
function confirmMutation(question: string, yes: boolean): boolean {
  if (isJsonMode() && !yes) jsonErr(`${question} Use --yes for non-interactive operation.`);
  try {
    requireConfirmation(question, yes);
    return true;
  } catch (error) {
    if (error instanceof Error && error.message === 'Operation cancelled. No changes made.') {
      info(error.message);
      return false;
    }
    throw error;
  }
}

export interface RecipeChangeSummary {
  additions: string[];
  replacements: string[];
  removals: string[];
}

interface NamedManifestItem {
  key: string;
  label: string;
  value: unknown;
}

function manifestItems(manifest: RecipeManifest): NamedManifestItem[] {
  const items: NamedManifestItem[] = [];
  for (const dependency of manifest.dependencies ?? []) {
    const scope = dependency.scope ?? 'default';
    const prefix = dependency.prefix ? `:${dependency.prefix}` : '';
    items.push({
      key: `dependency:${dependency.manager}:${dependency.name}:${scope}${prefix}`,
      label: `dependency ${dependency.manager}:${dependency.name} [${scope}]`,
      value: dependency,
    });
  }
  for (const kind of ['configuration', 'skills', 'integrations', 'artifacts'] as const) {
    for (const file of manifest.files?.[kind] ?? []) {
      items.push({
        key: `file:${kind}:${file.source}`,
        label: `file ${file.source} → ${file.target}`,
        value: file,
      });
    }
  }
  for (const check of manifest.verify ?? []) {
    items.push({ key: `check:${check.name}`, label: `verification ${check.name}`, value: check });
  }
  for (const entry of manifest.entries) {
    items.push({ key: `capability:${entry.area}.${entry.key}`, label: `capability ${entry.area}.${entry.key}`, value: entry });
  }
  for (const artifact of manifest.artifacts) {
    items.push({ key: `artifact:${artifact}`, label: `artifact ${artifact}`, value: artifact });
  }
  return items;
}

export function recipeManifestChanges(previous: RecipeManifest | undefined, next: RecipeManifest): RecipeChangeSummary {
  const oldItems = new Map((previous ? manifestItems(previous) : []).map((item) => [item.key, item]));
  const newItems = new Map(manifestItems(next).map((item) => [item.key, item]));
  const additions: string[] = [];
  const replacements: string[] = [];
  const removals: string[] = [];
  for (const [key, item] of newItems) {
    const old = oldItems.get(key);
    if (!old) additions.push(item.label);
    else if (JSON.stringify(old.value) !== JSON.stringify(item.value)) replacements.push(item.label);
  }
  for (const [key, item] of oldItems) if (!newItems.has(key)) removals.push(item.label);
  return {
    additions: additions.sort(),
    replacements: replacements.sort(),
    removals: removals.sort(),
  };
}

interface GuestRecipeDiff {
  added?: string[];
  changed?: string[];
  removed?: string[];
  protected?: string[];
}

function guestRecipeDiff(name: string, archive: string): GuestRecipeDiff {
  if (!agentExists(name)) throw new Error(`Agent '${name}' not found; recipe apply never creates instances.`);
  const agent = readAgentJson(name);
  setSshKey(agentKeyPath(name));
  const status = inspectVm({ pidFile: pidfilePath(name), disk: agent.disk, monitorSock: monitorSockPath(name) });
  if (status.state === 'unknown') throw new Error(`Cannot compare recipe with '${name}': ${status.detail}`);
  if (status.state !== 'running') {
    // Establish the proposal against actual installed state before asking for
    // confirmation. This uses the normal lifecycle path and never creates or
    // adopts an instance.
    if (!execUpCommand(name, { dev: false, graphics: agent.graphics })) {
      throw new Error(`Could not load '${name}' to establish the actual recipe comparison; refusing to apply.`);
    }
  }
  if (!waitForSsh(agent.ssh_port, VM_USER, 30, 2)) {
    throw new Error(`Could not establish the actual recipe comparison with '${name}'; refusing to apply.`);
  }
  if (!syncStateTool(name)) {
    throw new Error(`Could not deploy the current state tool to '${name}'; refusing to apply without an actual comparison.`);
  }
  const input = fs.openSync(archive, 'r');
  try {
    const result = spawnSync('ssh', sshArgs(agent, 'oc-state recipe diff --json'), {
      stdio: [input, 'pipe', 'pipe'], encoding: 'utf8',
    });
    if ((result.status ?? 1) !== 0) {
      throw new Error(`Could not establish the actual recipe comparison with '${name}': ${String(result.stderr || result.stdout || '').trim()}`);
    }
    let parsed: GuestRecipeDiff;
    try {
      parsed = JSON.parse(String(result.stdout || '').trim()) as GuestRecipeDiff;
    } catch {
      throw new Error(`Recipe comparison with '${name}' did not return JSON; refusing to apply.`);
    }
    return parsed;
  } finally {
    fs.closeSync(input);
  }
}

function printRecipeProposal(action: string, manifest: RecipeManifest, destination?: string, changes?: RecipeChangeSummary, guestDiff?: GuestRecipeDiff): void {
  if (isJsonMode()) return;
  info(`${action}${destination ? ` '${destination}'` : ''}:`);
  info(`  recipe: ${manifest.name} (${manifest.id})`);
  if (guestDiff) {
    const added = guestDiff.added ?? [];
    const changed = guestDiff.changed ?? [];
    const removed = guestDiff.removed ?? [];
    const protectedState = guestDiff.protected ?? [];
    if (added.length) info(`  additions: ${added.join(', ')}`);
    if (changed.length) info(`  replacements: ${changed.join(', ')}`);
    if (removed.length) info(`  removals: ${removed.join(', ')}`);
    if (protectedState.length) info(`  preserved personal state: ${protectedState.join(', ')}`);
    if (!added.length && !changed.length && !removed.length) info('  changes: none');
  } else if (changes) {
    if (changes.additions.length) info(`  additions: ${changes.additions.join(', ')}`);
    if (changes.replacements.length) info(`  replacements: ${changes.replacements.join(', ')}`);
    if (changes.removals.length) info(`  removals: ${changes.removals.join(', ')}`);
    if (!changes.additions.length && !changes.replacements.length && !changes.removals.length) info('  changes: none');
  } else {
    info('  actual installed changes are unavailable; refusing to continue.');
  }
  if (manifest.unresolved?.length) info(`  unresolved reconstruction requirements: ${manifest.unresolved.length}`);
}

function recipeDiff(name: string, file: string): void {
  const agent = prepare(name);
  let local: { path: string; manifest: RecipeManifest; cleanup: () => void };
  try { local = localRecipeArchive(file); } catch (error) { jsonErr(error instanceof Error ? error.message : String(error)); }
  const input = fs.openSync(local!.path, 'r');
  try {
    const result = spawnSync('ssh', sshArgs(agent, `oc-state recipe diff${isJsonMode() ? ' --json' : ''}`), {
      stdio: [input, 'pipe', 'pipe'], encoding: 'utf8',
    });
    if ((result.status ?? 1) !== 0) jsonErr(`Could not compare recipe with '${name}': ${String(result.stderr || result.stdout || '').trim()}`);
    const output = String(result.stdout || '').trim();
    if (isJsonMode()) {
      try { jsonOk(JSON.parse(output)); } catch { jsonErr(`Recipe diff in '${name}' did not return JSON.`); }
    } else if (output) info(output);
  } finally {
    fs.closeSync(input);
    local!.cleanup();
  }
}

function importRemote(agent: ReturnType<typeof readAgentJson>, command: 'install' | 'update', recipePath: string): { status: number; output: string } {
  if (!fs.existsSync(recipePath) || !fs.lstatSync(recipePath).isFile()) jsonErr(`Recipe archive not found: ${recipePath}`);
  const input = fs.openSync(recipePath, 'r');
  try {
    const result = spawnSync('ssh', sshArgs(agent, `oc-state recipe ${command}`), {
      stdio: [input, 'pipe', 'pipe'], encoding: 'utf8',
    });
    return { status: result.status ?? 1, output: `${result.stdout ?? ''}${result.stderr ?? ''}` };
  } finally {
    fs.closeSync(input);
  }
}

function localRecipeArchive(file: string): { path: string; manifest: RecipeManifest; cleanup: () => void } {
  if (!(fs.existsSync(file) && fs.lstatSync(file).isDirectory())) {
    return { path: file, manifest: verifyRecipeArchive(file), cleanup: () => {} };
  }
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'fauxmarchy-recipe-input-'));
  const archive = path.join(tempRoot, 'recipe.tar.zst');
  try {
    const manifest = packRecipeDirectory(file, archive);
    return { path: archive, manifest, cleanup: () => fs.rmSync(tempRoot, { recursive: true, force: true }) };
  } catch (error) {
    fs.rmSync(tempRoot, { recursive: true, force: true });
    throw error;
  }
}

export function registerRecipeCommand(program: Command): void {
  const recipe = program.command('recipe').description('Export, apply, check, compare and update shareable recipes');

  recipe.command('init <name> <destination>', { hidden: true })
    .description('Initialize an operational recipe directory from the installed recipe')
    .action((name: string, destination: string) => {
      if (isJsonMode()) jsonErr('recipe init creates a directory and cannot use --json');
      const agent = prepare(name);
      if (destination.endsWith('.tar.zst')) {
        const status = exportRemote(agent, destination, true);
        if (status !== 0) jsonErr(`Could not initialize recipe from '${name}'.`);
        info(`Initialized legacy shareable recipe '${destination}'.`);
        return;
      }
      if (!syncStateTool(name)) jsonErr(`Could not deploy the current state tool into '${name}'.`);
      try {
        exportOperationalDirectory(agent, destination, true, name);
      } catch (error) {
        jsonErr(error instanceof Error ? error.message : String(error));
      }
      info(`Initialized operational recipe directory '${destination}'.`);
    });

  recipe.command('export <name> [destination]')
    .description('Export or revise an operational recipe directory')
    .option('-y, --yes', 'Skip the confirmation when revising an existing recipe')
    .action((name: string, destination: string | undefined, opts: { yes?: boolean }) => {
      if (isJsonMode()) jsonErr('recipe export is a binary stream and cannot use --json');
      const agent = prepare(name);
      if (destination && !destination.endsWith('.tar.zst')) {
        if (!syncStateTool(name)) jsonErr(`Could not deploy the current state tool into '${name}'.`);
        let staged: StagedRecipe;
        try { staged = stageOperationalDirectory(agent, name); }
        catch (error) { jsonErr(error instanceof Error ? error.message : String(error)); }
        let failure: unknown;
        try {
          const revising = fs.existsSync(destination) && fs.lstatSync(destination).isDirectory() && fs.readdirSync(destination).length > 0;
          const existing = revising ? readDirectoryRecipe(destination) : undefined;
          printRecipeProposal('Proposed recipe revision', staged!.manifest, destination, recipeManifestChanges(existing, staged!.manifest));
          if (revising && !confirmMutation(`Revise recipe '${destination}'?`, opts.yes === true)) return;
          applyStagedRecipe(staged!, destination, false);
        } catch (error) {
          failure = error;
        } finally {
          fs.rmSync(staged!.root, { recursive: true, force: true });
        }
        if (failure) jsonErr(failure instanceof Error ? failure.message : String(failure));
        info(`Exported operational recipe directory '${destination}'.`);
        return;
      }
      const status = exportRemote(agent, destination, true);
      if (status !== 0) jsonErr(`Could not export recipe from '${name}'.`);
  });

  recipe.command('apply <file> <name>')
    .description('Apply an owned operational recipe to an existing instance')
    .option('-y, --yes', 'Skip the confirmation before changing existing work')
    .action((file: string, name: string, opts: { yes?: boolean }) => {
      if (!agentExists(name)) jsonErr(`Agent '${name}' not found; recipe apply never creates instances.`);
      let manifest: RecipeManifest;
      try {
        if (!fs.existsSync(file) || !fs.lstatSync(file).isDirectory()) jsonErr('recipe apply requires a version 2 operational recipe directory');
        manifest = readDirectoryRecipe(file);
      } catch (error) { jsonErr(error instanceof Error ? error.message : String(error)); }
      if (isJsonMode() && !opts.yes) jsonErr(`Apply recipe '${manifest!.name}' requires --yes in JSON mode.`);
      let input: { path: string; manifest: RecipeManifest; cleanup: () => void } | undefined;
      let failure: unknown;
      try {
        input = localRecipeArchive(file);
        const actual = guestRecipeDiff(name, input.path);
        printRecipeProposal('Proposed recipe application', manifest!, undefined, undefined, actual);
        if (!confirmMutation(`Apply recipe '${manifest!.name}' to '${name}'?`, opts.yes === true)) return;
        installDirectory(file, name, { createIfMissing: false });
      } catch (error) {
        failure = error;
      } finally {
        input?.cleanup();
      }
      if (failure) jsonErr(failure instanceof Error ? failure.message : String(failure));
    });

  recipe.command('check <file> [name]')
    .description('Check recipe integrity, and optionally installed functionality')
    .action((file: string, name?: string) => {
      try { verifyDirectory(file, name); }
      catch (error) { jsonErr(error instanceof Error ? error.message : String(error)); }
    });

  for (const command of ['install'] as const) {
    recipe.command(`${command} <name> <file>`, { hidden: true })
      .description('Legacy archive recipe install')
      .action((name: string, file: string) => {
        let manifest: RecipeManifest;
        try { manifest = fs.existsSync(file) && fs.lstatSync(file).isDirectory() ? readDirectoryRecipe(file) : verifyRecipeArchive(file); }
        catch (error) { jsonErr(error instanceof Error ? error.message : String(error)); }
        if (fs.existsSync(file) && fs.lstatSync(file).isDirectory()) {
          try { installDirectory(file, name, {}); } catch (error) { jsonErr(error instanceof Error ? error.message : String(error)); }
          return;
        }
        const agent = prepare(name);
        if (manifest!.version === 2) {
          syncStateTool(name);
          requireRecipeOwner(agent, manifest!);
        }
        const result = importRemote(agent, command, file);
        if (result.status !== 0) jsonErr(`Could not ${command} recipe into '${name}': ${result.output.trim()}`);
        if (isJsonMode()) jsonOk({ name, recipe: command === 'install' ? 'installed' : 'updated' });
        else info(`${command === 'install' ? 'Installed' : 'Updated'} recipe in '${name}'.`);
      });
  }

  recipe.command('verify <file>', { hidden: true })
    .description('Legacy recipe integrity check')
    .action((file: string) => {
      try {
        if (fs.existsSync(file) && fs.lstatSync(file).isDirectory()) {
          const manifest = readDirectoryRecipe(file);
          if (isJsonMode()) jsonOk({ valid: true, directory_integrity: true, id: manifest.id, entries: manifest.entries.length });
          else info(`Recipe directory '${file}' is valid (${manifest.id}).`);
          return;
        }
        const manifest = verifyRecipeArchive(file);
        if (isJsonMode()) jsonOk({ valid: true, id: manifest.id, entries: manifest.entries.length, artifacts: manifest.artifacts.length });
        else info(`Recipe '${manifest.name}' is valid (${manifest.entries.length} entries, ${manifest.artifacts.length} artifacts).`);
      } catch (error) {
        jsonErr(error instanceof Error ? error.message : String(error));
      }
    });

  recipe.command('diff <file> <name>')
    .description('Compare an operational recipe with an existing instance')
    .option('--legacy', 'Interpret arguments as the old NAME FILE order')
    .action((file: string, name: string, opts: { legacy?: boolean }) => {
      // The explicit flag is the supported compatibility boundary. Do not use
      // filesystem existence or agent names to guess: both arguments can be
      // valid paths/names in a real workspace.
      if (opts.legacy) recipeDiff(file, name);
      else recipeDiff(name, file);
    });

  recipe.command('update <path> [legacyFile]')
    .description('Check for newer dependency versions (source-aware updates deferred)')
    .option('-a, --apply', 'Accept proposed updates individually')
    .option('-A, --apply-all', 'Accept the whole compatible update plan')
    .action((recipePath: string, legacyFile: string | undefined, opts: { apply?: boolean; applyAll?: boolean }) => {
      if (opts.apply && opts.applyAll) jsonErr('recipe update options -a and -A are mutually exclusive.');
      if (legacyFile) {
        const name = recipePath;
        const file = legacyFile;
        if (!agentExists(name)) jsonErr(`Agent '${name}' not found.`);
        const agent = prepare(name);
        const result = importRemote(agent, 'update', file);
        if (result.status !== 0) jsonErr(`Could not update recipe into '${name}': ${result.output.trim()}`);
        if (isJsonMode()) jsonOk({ name, recipe: 'updated', legacy: true });
        else info(`Updated legacy recipe in '${name}'.`);
        return;
      }
      jsonErr('Source-aware recipe dependency updates are not implemented yet; no changes made.');
    });
}
