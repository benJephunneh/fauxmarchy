import { spawnSync } from 'child_process';
import { Command } from 'commander';
import { VM_USER } from '../config.js';
import { agentExists, agentKeyPath, readAgentJson } from '../registry.js';
import { isJsonMode, jsonErr, jsonOk, info } from '../output.js';
import { setSshKey, sshOpts, sshRun, waitForSsh } from '../ssh.js';

function prepare(name: string): ReturnType<typeof readAgentJson> {
  if (!agentExists(name)) jsonErr(`Agent '${name}' not found.`);
  setSshKey(agentKeyPath(name));
  const agent = readAgentJson(name);
  if (!waitForSsh(agent.ssh_port, VM_USER, 1, 1)) {
    jsonErr(`Agent '${name}' is not reachable; state operations require a running guest.`);
  }
  return agent;
}

function streamRemote(agent: ReturnType<typeof readAgentJson>, command: string, input: 'inherit' | 'ignore' = 'ignore'): number {
  const result = spawnSync('ssh', [
    ...sshOpts(), '-o', 'BatchMode=yes', '-p', String(agent.ssh_port),
    `${VM_USER}@127.0.0.1`, command,
  ], { stdio: [input, 'inherit', 'inherit'] });
  return result.status ?? 1;
}

export function registerStateCommand(program: Command): void {
  const state = program.command('state', { hidden: true }).description('Legacy private state archive operations');

  state
    .command('export <name>')
    .description('Stream the agent manifest and content-addressed artifacts as a .tar.zst archive')
    .action((name: string) => {
      if (isJsonMode()) jsonErr('state export is a binary stream and cannot use --json');
      const agent = prepare(name);
      const status = streamRemote(agent, 'oc-state export');
      if (status !== 0) jsonErr(`Could not export state from '${name}'.`);
    });

  state
    .command('check <name>')
    .description('Report unrecorded changes in the agent manifest')
    .action((name: string) => {
      const agent = prepare(name);
      const result = sshRun(agent.ssh_port, VM_USER, `oc-state check${isJsonMode() ? ' --json' : ''}`, { silent: true });
      if (!result.ok) jsonErr(`Could not check state in '${name}': ${result.output.trim()}`);
      if (isJsonMode()) {
        try {
          jsonOk(JSON.parse(result.output));
        } catch {
          jsonErr(`State check in '${name}' did not return JSON.`);
        }
      } else {
        info(result.output.trim());
      }
    });

  state
    .command('import <name>')
    .description('Materialise a .tar.zst state archive into a fresh or baseline-only agent')
    .action((name: string) => {
      const agent = prepare(name);
      const status = streamRemote(agent, 'oc-state import', 'inherit');
      if (status !== 0) jsonErr(`Could not import state into '${name}'.`);
      if (isJsonMode()) jsonOk({ name, imported: true });
      else info(`Imported portable state into '${name}'.`);
    });
}
