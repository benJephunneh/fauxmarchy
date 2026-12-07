import * as fs from 'fs';
import { spawnSync } from 'child_process';
import { Command } from 'commander';
import { VM_USER } from '../config.js';
import { agentExists, agentKeyPath, readAgentJson } from '../registry.js';
import { isJsonMode, jsonErr, jsonOk, info } from '../output.js';
import { setSshKey, sshOpts, waitForSsh } from '../ssh.js';
import { readDirectoryRecipe, verifyRecipeArchive } from '../recipe-format.js';
import { installDirectory } from './install.js';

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

export function registerRecipeCommand(program: Command): void {
  const recipe = program.command('recipe').description('Shareable agent recipe operations (separate from private state archives)');

  recipe.command('init <name> <file>')
    .description('Create a new shareable recipe archive from the agent’s explicitly opted-in entries')
    .action((name: string, file: string) => {
      if (isJsonMode()) jsonErr('recipe init creates a binary archive and cannot use --json');
      const agent = prepare(name);
      const status = exportRemote(agent, file, true);
      if (status !== 0) jsonErr(`Could not initialize recipe from '${name}'.`);
      info(`Initialized shareable recipe '${file}'.`);
    });

  recipe.command('export <name> [file]')
    .description('Export explicitly shareable entries and their content-addressed artifacts')
    .action((name: string, file?: string) => {
      if (isJsonMode()) jsonErr('recipe export is a binary stream and cannot use --json');
      const agent = prepare(name);
      const status = exportRemote(agent, file);
      if (status !== 0) jsonErr(`Could not export recipe from '${name}'.`);
    });

  for (const command of ['install', 'update'] as const) {
    recipe.command(`${command} <name> <file>`)
      .description(command === 'install'
        ? 'Install a recipe into a fresh or baseline-only agent'
        : 'Update an agent from a recipe while preserving personal state')
      .action((name: string, file: string) => {
        if (fs.existsSync(file) && fs.lstatSync(file).isDirectory()) {
          try { installDirectory(file, name, {}); } catch (error) { jsonErr(error instanceof Error ? error.message : String(error)); }
          return;
        }
        const agent = prepare(name);
        const result = importRemote(agent, command, file);
        if (result.status !== 0) jsonErr(`Could not ${command} recipe into '${name}': ${result.output.trim()}`);
        if (isJsonMode()) jsonOk({ name, recipe: command === 'install' ? 'installed' : 'updated' });
        else info(`${command === 'install' ? 'Installed' : 'Updated'} recipe in '${name}'.`);
      });
  }

  recipe.command('verify <file>')
    .description('Validate recipe structure, artifact digests, and credential boundaries locally')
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

  recipe.command('diff <name> <file>')
    .description('Compare a recipe with the agent’s installed shareable state')
    .action((name: string, file: string) => {
      const agent = prepare(name);
      try { verifyRecipeArchive(file); } catch (error) { jsonErr(error instanceof Error ? error.message : String(error)); }
      const input = fs.openSync(file, 'r');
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
      }
    });
}
