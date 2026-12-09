import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { spawnSync } from 'child_process';
import { Command } from 'commander';
import { VM_USER } from '../config.js';
import { agentExists, agentKeyPath, readAgentJson } from '../registry.js';
import { isJsonMode, jsonErr, jsonOk, info } from '../output.js';
import { requireConfirmation } from '../confirm.js';
import { setSshKey, sshOpts, waitForSsh } from '../ssh.js';
import { packRecipeDirectory, readDirectoryRecipe, verifyRecipeArchive, type RecipeManifest } from '../recipe-format.js';
import { installDirectory, verifyDirectory } from './install.js';
import { syncStateTool } from './control.js';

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

export function exportOperationalDirectory(agent: ReturnType<typeof readAgentJson>, destination: string, refuseExisting: boolean, draftName?: string): void {
  let existing: RecipeManifest | undefined;
  if (fs.existsSync(destination)) {
    if (!fs.lstatSync(destination).isDirectory()) jsonErr(`Recipe destination is not a directory: ${destination}`);
    if (fs.readdirSync(destination).length) {
      if (refuseExisting) jsonErr(`Refusing to overwrite non-empty recipe directory '${destination}'.`);
      try {
        existing = readDirectoryRecipe(destination);
      } catch (error) {
        jsonErr(`Recipe directory '${destination}' cannot be refreshed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  } else {
    fs.mkdirSync(destination, { recursive: true, mode: 0o700 });
  }

  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'fauxmarchy-recipe-export-'));
  const archive = path.join(tempRoot, 'recipe.tar.zst');
  let fd: number | undefined;
  try {
    fd = fs.openSync(archive, 'wx', 0o600);
    const command = `oc-state recipe export-directory${draftName ? ` --name ${shellQuote(draftName)}` : ''}`;
    const result = spawnSync('ssh', sshArgs(agent, command), {
      stdio: ['ignore', fd, 'inherit'],
    });
    if ((result.status ?? 1) !== 0) jsonErr(`Could not export an operational recipe from '${agent.name}'.`);
    fs.closeSync(fd);
    fd = undefined;
    const manifest = verifyRecipeArchive(archive);
    if (manifest.version !== 2) jsonErr(`Agent '${agent.name}' exported a legacy recipe; an operational directory recipe is required.`);
    const materialized = path.join(tempRoot, 'recipe');
    fs.mkdirSync(materialized, { mode: 0o700 });
    const extract = spawnSync('tar', [
      '--zstd', '--extract', '--file', archive, '--directory', materialized,
      '--no-same-owner', '--no-same-permissions', '--no-overwrite-dir',
    ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    if (extract.status !== 0) jsonErr(`Could not materialise the operational recipe directory: ${String(extract.stderr || 'tar failed').trim()}`);
    const next = readDirectoryRecipe(materialized);
    if (existing && existing.id !== next.id) {
      jsonErr(`Recipe directory '${destination}' belongs to '${existing.id}', not '${next.id}'; refusing to overwrite an unrelated recipe.`);
    }
    if (existing) {
      for (const kind of ['configuration', 'skills', 'integrations', 'artifacts'] as const) {
        for (const file of existing.files?.[kind] ?? []) fs.rmSync(path.join(destination, file.source), { force: true });
      }
      for (const hash of existing.artifacts) fs.rmSync(path.join(destination, 'blobs', hash), { force: true });
    }
    fs.cpSync(materialized, destination, { recursive: true, force: true });
    readDirectoryRecipe(destination);
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
}

function confirmMutation(question: string, yes: boolean): void {
  if (isJsonMode() && !yes) jsonErr(`${question} Use --yes for non-interactive operation.`);
  requireConfirmation(question, yes);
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
      exportOperationalDirectory(agent, destination, true, name);
      info(`Initialized operational recipe directory '${destination}'.`);
    });

  recipe.command('export <name> [destination]')
    .description('Export or revise an operational recipe directory')
    .option('-y, --yes', 'Skip the confirmation when revising an existing recipe')
    .action((name: string, destination: string | undefined, opts: { yes?: boolean }) => {
      if (isJsonMode()) jsonErr('recipe export is a binary stream and cannot use --json');
      if (destination && !destination.endsWith('.tar.zst') && fs.existsSync(destination) && fs.lstatSync(destination).isDirectory() && fs.readdirSync(destination).length) {
        confirmMutation(`Revise recipe '${destination}'?`, opts.yes === true);
      }
      const agent = prepare(name);
      if (destination && !destination.endsWith('.tar.zst')) {
        if (!syncStateTool(name)) jsonErr(`Could not deploy the current state tool into '${name}'.`);
        exportOperationalDirectory(agent, destination, false);
        info(`Exported operational recipe directory '${destination}'.`);
        return;
      }
      const status = exportRemote(agent, destination);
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
      confirmMutation(`Apply recipe '${manifest!.name}' to '${name}'?`, opts.yes === true);
      try {
        installDirectory(file, name, { createIfMissing: false });
      } catch (error) { jsonErr(error instanceof Error ? error.message : String(error)); }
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
      // The explicit flag is the supported compatibility boundary. For old
      // callers that cannot add it, a known first agent is unambiguous and is
      // accepted as the historical order without guessing arbitrary paths.
      if (opts.legacy || (agentExists(file) && !agentExists(name))) recipeDiff(file, name);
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
