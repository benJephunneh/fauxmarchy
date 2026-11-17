import * as fs from 'fs';
import { spawnSync } from 'child_process';
import { Command } from 'commander';
import { BASE_DISK, DISK_SIZE, VM_USER } from '../config.js';
import {
  agentDir, agentExists, agentKeyPath, agentEnvPath, readAgentJson, writeAgentJson,
  nextIndex, listAgents, pidfilePath, monitorSockPath,
} from '../registry.js';
import { isRunning, readPid, killPid, qemuImgCreate, removeMonitorSock } from '../vm.js';
import { isJsonMode, jsonOk, jsonErr, info } from '../output.js';
import { execUpCommand } from './control.js';

function createAgentKey(dir: string): void {
  const key = `${dir}/id_ed25519`;
  if (fs.existsSync(key)) return;
  const r = spawnSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', 'agent', '-f', key]);
  if (r.status !== 0) jsonErr('ssh-keygen failed while creating the agent key.');
}

/**
 * The guest's service reads this file on boot, so the harness choice travels
 * with the agent rather than being baked into the image.
 */
function writeHarnessEnv(name: string, harness: string): void {
  const file = agentEnvPath(name);
  let lines: string[] = [];
  if (fs.existsSync(file)) {
    lines = fs.readFileSync(file, 'utf8').split('\n')
      .filter((l: string) => !l.startsWith('AGENT_HARNESS='));
  }
  while (lines.length && lines[lines.length - 1] === '') lines.pop();
  lines.push(`AGENT_HARNESS=${harness}`);
  fs.writeFileSync(file, lines.join('\n') + '\n', { mode: 0o600 });
}

export function registerAgentCommands(program: Command): void {
  program
    .command('create <name> [flags...]')
    .description('Create and start an agent (--no-start to skip boot)')
    .option('--no-start', 'Create without starting')
    .option('--dev', 'Mount services/ via 9p (dev mode)')
    .option('--graphics <mode>', 'gl | vnc | none', 'gl')
    .option('--harness <name>', 'Main-session harness: pi | hermes | omarchy', 'pi')
    .action((name: string, _flags: string[], opts: { start: boolean; dev?: boolean; graphics?: 'gl' | 'vnc' | 'none'; harness?: string }) => {
      if (!/^[a-zA-Z0-9_-]+$/.test(name)) {
        jsonErr('Invalid name. Use alphanumeric, dash, underscore.');
      }
      if (agentExists(name)) jsonErr(`Agent '${name}' already exists.`);
      if (!fs.existsSync(BASE_DISK)) {
        jsonErr("No base image found. Run 'open-computer base fetch' first.");
      }

      const dir = agentDir(name);
      const index = nextIndex();
      fs.mkdirSync(dir, { recursive: true });

      // A thin overlay on the golden image: each agent carries only its delta.
      if (!qemuImgCreate(`${dir}/disk.qcow2`, BASE_DISK, DISK_SIZE)) {
        jsonErr('qemu-img create failed (overlay not created).');
      }
      createAgentKey(dir);

      const agent = writeAgentJson(name, index, opts.harness ?? 'pi');
      writeHarnessEnv(name, opts.harness ?? 'pi');
      const { ssh_port, vnc_port, app_port } = agent;
      const desktop = `http://localhost:${app_port}`;

      if (!opts.start) {
        if (isJsonMode()) {
          jsonOk({ name, index, ssh_port, vnc_port, app_port, desktop_url: desktop, started: false });
        } else {
          info(`Created agent '${name}':`);
          info(`  SSH:      ssh -i ${agentKeyPath(name)} -p ${ssh_port} ${VM_USER}@localhost`);
          info(`  Desktop:  ${desktop}`);
          info('');
          info(`Start with: open-computer up ${name}`);
        }
        return;
      }

      const started = execUpCommand(name, { dev: opts.dev ?? false, graphics: opts.graphics ?? 'gl' });

      if (isJsonMode()) {
        jsonOk({ name, index, ssh_port, vnc_port, app_port, desktop_url: desktop, started });
      } else {
        info(`Created agent '${name}':`);
        info(`  SSH:      ssh -i ${agentKeyPath(name)} -p ${ssh_port} ${VM_USER}@localhost`);
        info(`  Desktop:  ${desktop}`);
      }
    });

  program
    .command('destroy <name>')
    .description('Delete an agent and its disk')
    .action((name: string) => {
      if (!agentExists(name)) jsonErr(`Agent '${name}' not found.`);

      const pf = pidfilePath(name);
      if (isRunning(pf)) {
        if (!isJsonMode()) info(`Agent '${name}' is running — killing it first...`);
        killPid(pf);
        removeMonitorSock(monitorSockPath(name));
      }

      fs.rmSync(agentDir(name), { recursive: true, force: true });

      if (isJsonMode()) jsonOk({ name });
      else info(`Destroyed agent '${name}'.`);
    });

  program
    .command('list')
    .description('List all agents and their status')
    .action(() => {
      const names = listAgents();

      if (isJsonMode()) {
        const agents = names.map((entry) => {
          const data = readAgentJson(entry);
          const pf = pidfilePath(entry);
          const running = isRunning(pf);
          const pid = running ? readPid(pf) : undefined;
          return {
            name: data.name,
            status: running ? 'running' : 'stopped',
            ssh_port: data.ssh_port,
            app_port: data.app_port,
            desktop_url: `http://localhost:${data.app_port}`,
            created: data.created,
            ...(pid !== null && pid !== undefined ? { pid } : {}),
          };
        });
        jsonOk({ agents });
        return;
      }

      if (names.length === 0) {
        info('No agents yet. Create one with: open-computer create <name>');
        return;
      }

      const widths = { name: 16, status: 8, ssh: 8, app: 8, desktop: 26 };
      const line = (cells: string[]) => cells
        .map((c, i) => c.padEnd(Object.values(widths)[i]))
        .join(' ');
      console.log(line(['NAME', 'STATUS', 'SSH', 'APP', 'DESKTOP']) + ' CREATED');
      console.log(line(['----', '------', '---', '---', '-------']) + ' -------');

      for (const entry of names) {
        const data = readAgentJson(entry);
        const status = isRunning(pidfilePath(entry)) ? 'running' : 'stopped';
        console.log(line([
          data.name,
          status,
          `:${data.ssh_port}`,
          `:${data.app_port}`,
          `http://localhost:${data.app_port}`,
        ]) + ` ${data.created.split('T')[0]}`);
      }
    });
}
