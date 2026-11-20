import * as fs from 'fs';
import { spawnSync } from 'child_process';
import { Command } from 'commander';
import { BASE_DISK, DISK_SIZE, VM_USER, ROOT } from '../config.js';
import {
  agentDir, agentExists, agentKeyPath, agentEnvPath, readAgentJson, writeAgentJson,
  updateAgentJson, nextIndex, listAgents, pidfilePath, monitorSockPath,
} from '../registry.js';
import { isRunning, readPid, killPid, qemuImgCreate, removeMonitorSock } from '../vm.js';
import { sshRun, setSshKey, scpTo } from '../ssh.js';
import { isJsonMode, jsonOk, jsonErr, info } from '../output.js';
import { execUpCommand } from './control.js';

function createAgentKey(dir: string): void {
  const key = `${dir}/id_ed25519`;
  if (fs.existsSync(key)) return;
  const r = spawnSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', 'agent', '-f', key]);
  if (r.status !== 0) jsonErr('ssh-keygen failed while creating the agent key.');
}

/** Harnesses the guest service knows about (services/interface-service/harnesses). */
const HARNESS_NAMES = ['pi', 'hermes', 'codex', 'omarchy'];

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

interface CreateOptions {
  start: boolean;
  dev?: boolean;
  graphics?: 'gl' | 'vnc' | 'none';
  harness?: string;
}

/** Create an agent's overlay, key and record. Shared by `create` and `start`. */
function createAgent(name: string, opts: CreateOptions) {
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

  const harness = opts.harness ?? 'pi';
  if (!HARNESS_NAMES.includes(harness)) {
    jsonErr(`Unknown harness '${harness}'. Choose one of: ${HARNESS_NAMES.join(', ')}.`);
  }

  // A thin overlay on the golden image: each agent carries only its delta.
  if (!qemuImgCreate(`${dir}/disk.qcow2`, BASE_DISK, DISK_SIZE)) {
    jsonErr('qemu-img create failed (overlay not created).');
  }
  createAgentKey(dir);

  const agent = writeAgentJson(name, index, harness);
  writeHarnessEnv(name, harness);
  return agent;
}

export function registerAgentCommands(program: Command): void {
  program
    .command('create <name> [flags...]')
    .description('Create and start an agent (--no-start to skip boot)')
    .option('--no-start', 'Create without starting')
    .option('--dev', 'Mount services/ via 9p (dev mode)')
    .option('--graphics <mode>', 'gl | vnc | none', 'gl')
    .option('--harness <name>', 'Main-session harness: pi | hermes | codex | omarchy', 'pi')
    .action((name: string, _flags: string[], opts: { start: boolean; dev?: boolean; graphics?: 'gl' | 'vnc' | 'none'; harness?: string }) => {
      const agent = createAgent(name, opts);
      const { ssh_port, vnc_port, app_port } = agent;
      const desktop = `http://localhost:${app_port}`;

      if (!opts.start) {
        if (isJsonMode()) {
          jsonOk({ name, index: agent.index, ssh_port, vnc_port, app_port, desktop_url: desktop, started: false });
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
        jsonOk({ name, index: agent.index, ssh_port, vnc_port, app_port, desktop_url: desktop, started });
      } else {
        info(`Created agent '${name}':`);
        info(`  SSH:      ssh -i ${agentKeyPath(name)} -p ${ssh_port} ${VM_USER}@localhost`);
        info(`  Desktop:  ${desktop}`);
      }
    });

  // The first run of this project is four commands, and a new user stops at the
  // second one. This collapses it: create if nothing exists, start if stopped,
  // print the URL and the one step that follows (Codex login, no API key).
  program
    .command('start [name]')
    .description('Create an agent if there is none, start it, and open its window')
    .option('--harness <name>', 'Harness for a newly created agent', 'codex')
    .option('--no-window', 'Start the agent but do not open a window')
    .action((name: string | undefined, opts: { harness?: string; window?: boolean }) => {
      const existing = listAgents();
      const target = name ?? existing[0] ?? 'agent';
      const creating = !agentExists(target);
      if (creating && existing.length > 0 && !name) {
        jsonErr(`Agents exist (${existing.join(', ')}); pass a name: open-computer start ${existing[0]}`);
      }
      if (creating) createAgent(target, { start: false, harness: opts.harness ?? 'codex' });

      const data = readAgentJson(target);
      if (!isRunning(pidfilePath(target))) {
        execUpCommand(target, { dev: false, graphics: 'gl' });
      }

      const desktop = `http://localhost:${data.app_port}`;
      if (isJsonMode()) {
        jsonOk({ name: target, created: creating, harness: data.harness ?? 'codex', desktop_url: desktop, window: opts.window !== false });
        return;
      }
      if (creating) info(`Created agent '${target}' on the ${data.harness ?? 'codex'} harness.`);
      info(`  SSH:      ssh -i ${agentKeyPath(target)} -p ${data.ssh_port} ${VM_USER}@localhost`);
      info(`  Desktop:  ${desktop}`);

      // A window, not a tab. The script waits for the service before opening, so
      // a cold boot does not produce a browser error page.
      if (opts.window !== false) {
        const launched = spawnSync(`${ROOT}/scripts/window.sh`, [target], { stdio: 'ignore' });
        if (launched.status !== 0) {
          info('  (no window opened — run scripts/window.sh yourself if you want one)');
        }
      }
      if ((data.harness ?? 'codex') === 'codex') {
        info('  First run: open the desktop, Config → Log in to Codex, enter the code at');
        info('             https://auth.openai.com/codex/device — no API key needed.');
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
            harness: data.harness ?? 'pi',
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

      const widths = { name: 16, status: 8, harness: 9, ssh: 8, app: 8, desktop: 26 };
      const line = (cells: string[]) => cells
        .map((c, i) => c.padEnd(Object.values(widths)[i]))
        .join(' ');
      console.log(line(['NAME', 'STATUS', 'HARNESS', 'SSH', 'APP', 'DESKTOP']) + ' CREATED');
      console.log(line(['----', '------', '-------', '---', '---', '-------']) + ' -------');

      for (const entry of names) {
        const data = readAgentJson(entry);
        const status = isRunning(pidfilePath(entry)) ? 'running' : 'stopped';
        console.log(line([
          data.name,
          status,
          data.harness ?? 'pi',
          `:${data.ssh_port}`,
          `:${data.app_port}`,
          `http://localhost:${data.app_port}`,
        ]) + ` ${data.created.split('T')[0]}`);
      }
    });

  /**
   * The harness is read by the guest's service at boot, so a change needs a
   * restart to take effect; --restart does that through the agent's own SSH.
   */
  program
    .command('harness <name> [harness]')
    .description('Show or change the harness that runs an agent (pi, hermes, omarchy)')
    .option('--restart', 'Restart the guest service so a change takes effect')
    .action((name: string, harness: string | undefined, opts: { restart?: boolean }) => {
      if (!agentExists(name)) {
        jsonErr(`No agent named '${name}'.`);
        return;
      }
      const data = readAgentJson(name);
      const current = data.harness ?? 'pi';

      if (!harness) {
        if (isJsonMode()) {
          jsonOk({ name, harness: current, running: isRunning(pidfilePath(name)) });
        } else {
          info(`${name}: harness is ${current}`);
          info('Change it with: open-computer harness <name> <pi|hermes|omarchy> --restart');
        }
        return;
      }

      if (!HARNESS_NAMES.includes(harness)) {
        jsonErr(`Unknown harness '${harness}'. Choose one of: ${HARNESS_NAMES.join(', ')}.`);
        return;
      }

      const running = isRunning(pidfilePath(name));
      updateAgentJson(name, { harness });
      writeHarnessEnv(name, harness);

      let restarted = false;
      if (running) {
        // The guest reads its own copy of the env file, so publish it there
        // before restarting — otherwise the switch never leaves the host.
        setSshKey(agentKeyPath(name));
        const pushed = scpTo(
          data.ssh_port, VM_USER, agentEnvPath(name), '/home/omarchy/agent.env', { silent: true },
        );
        if (!pushed) {
          jsonErr(`Could not copy the harness setting into '${name}'.`);
          return;
        }
        if (opts.restart) {
          const r = sshRun(data.ssh_port, VM_USER, 'sudo -n systemctl restart open-computer');
          restarted = r.ok;
          if (!r.ok) jsonErr(`Could not restart the service in '${name}': ${r.output.trim()}`);
        }
      }

      if (isJsonMode()) {
        jsonOk({ name, harness, previous: current, running, restarted });
        return;
      }

      info(`${name}: harness ${current} → ${harness}`);
      if (restarted) {
        info('Service restarted; the next prompt runs on the new harness.');
      } else if (running) {
        info('Takes effect on the next service restart (add --restart, or restart the guest).');
      }
    });
}
