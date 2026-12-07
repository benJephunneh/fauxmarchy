import * as fs from 'fs';
import * as path from 'path';
import { spawnSync } from 'child_process';
import { Command } from 'commander';
import { BASE_DISK, DISK_SIZE, HOME_DISK_SIZE, VM_USER, ROOT } from '../config.js';
import {
  agentDir, agentExists, agentKeyPath, agentEnvPath, readAgentJson, writeAgentJson,
  updateAgentJson, nextIndex, listAgents, pidfilePath, monitorSockPath, renameAgent,
} from '../registry.js';
import { isRunning, inspectVm, killPid, qemuImgCreate, qemuImgCreateHome, removeMonitorSock } from '../vm.js';
import { sshRun, setSshKey, scpTo } from '../ssh.js';
import { isJsonMode, jsonOk, jsonErr, info } from '../output.js';
import { execUpCommand } from './control.js';
import { imageSize, homeUsed, usedPercent } from '../volume.js';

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
  /** An existing home volume to reuse: the system disk can be rebuilt under it. Copies it. */
  home?: string;
  /** An existing home volume to attach where it already lives: no copy. */
  homeRef?: string;
}

/** Create an agent's overlay, key and record. Shared by `create` and `start`. */
export function createAgent(name: string, opts: CreateOptions) {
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

  const harness = opts.harness ?? 'codex';
  if (!HARNESS_NAMES.includes(harness)) {
    jsonErr(`Unknown harness '${harness}'. Choose one of: ${HARNESS_NAMES.join(', ')}.`);
  }

  // A thin overlay on the golden image: each agent carries only its delta.
  if (!qemuImgCreate(`${dir}/disk.qcow2`, BASE_DISK, DISK_SIZE)) {
    jsonErr('qemu-img create failed (overlay not created).');
  }
  // The user's own volume. Reusing one is how a rebuilt system disk keeps the
  // login, the workspace and the plugin: the blocks that belong to the system
  // never touch this file.
  const homeDisk = `${dir}/home.qcow2`;
  if (opts.homeRef) {
    // Attach a volume where it already lives: no copy, so a rebase costs a boot
    // rather than 16 GB of writes. qemu's write lock keeps two running agents
    // from sharing one, which is the safety a copy would have bought anyway.
    if (!fs.existsSync(opts.homeRef)) jsonErr(`Home volume not found: ${opts.homeRef}`);
  } else if (opts.home) {
    if (!fs.existsSync(opts.home)) jsonErr(`Home volume not found: ${opts.home}`);
    fs.copyFileSync(opts.home, homeDisk);
  } else if (!fs.existsSync(homeDisk)) {
    if (!qemuImgCreateHome(homeDisk, HOME_DISK_SIZE)) {
      jsonErr('Could not create the home volume (qemu-img/mkfs failed).');
    }
  }

  createAgentKey(dir);

  let agent = writeAgentJson(name, index, harness);
  if (opts.homeRef) {
    agent = updateAgentJson(name, { home_disk: path.resolve(opts.homeRef) });
  }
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
    .option('--harness <name>', 'Main-session harness: pi | hermes | codex | omarchy', 'codex')
    .option('--home <path>', 'Copy an existing home volume into the new agent')
    .option('--home-ref <path>', 'Attach an existing home volume where it lives, without copying it')
    .action((name: string, _flags: string[], opts: { start: boolean; dev?: boolean; graphics?: 'gl' | 'vnc' | 'none'; harness?: string; home?: string; homeRef?: string }) => {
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
        if (!execUpCommand(target, { dev: false, graphics: 'gl' })) {
          jsonErr(`Could not start '${target}'.`);
        }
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
    .description('Delete an agent and its disks')
    .option('--keep-home <path>', "Move the agent's home volume there instead of deleting it")
    .option('--force', 'Delete the home volume too (logins, files, plugin state)')
    .action((name: string, opts: { keepHome?: string; force?: boolean }) => {
      if (!agentExists(name)) jsonErr(`Agent '${name}' not found.`);

      const record = readAgentJson(name);
      const pf = pidfilePath(name);
      const vm = inspectVm({ disk: record.disk, pidFile: pf, monitorSock: monitorSockPath(name) });
      if (vm.state === 'unknown') {
        jsonErr(`Cannot destroy '${name}' safely: ${vm.detail}`);
      }
      if (vm.state === 'running') {
        if (!isJsonMode()) info(`Agent '${name}' is running — killing it first...`);
        if (!killPid(pf, record.disk, monitorSockPath(name))) {
          jsonErr(`Could not verify termination of '${name}'; its volumes were left in place.`);
        }
        removeMonitorSock(monitorSockPath(name));
      } else if (vm.stalePidfile) {
        fs.rmSync(pf, { force: true });
      }

      // The home volume is the only copy of what the agent authenticated into
      // and wrote. Deleting it by accident costs a login and every file, so it
      // takes an explicit choice rather than sharing a flag with "remove disk".
      const home = `${agentDir(name)}/home.qcow2`;
      if (fs.existsSync(home)) {
        if (opts.keepHome) {
          fs.mkdirSync(path.dirname(opts.keepHome), { recursive: true });
          try {
            // Move, not copy: the agent is going away, so a rename is both
            // correct and instant. A cross-device destination falls back to a
            // copy, which the directory removal below then cleans up.
            fs.renameSync(home, opts.keepHome);
          } catch {
            fs.copyFileSync(home, opts.keepHome);
          }
          if (!isJsonMode()) info(`Home volume kept at ${opts.keepHome}`);
        } else if (!opts.force) {
          jsonErr(
            `Agent '${name}' has a home volume — its logins, files and plugin state live there.\n` +
            `Keep it:    open-computer destroy ${name} --keep-home ./${name}-home.qcow2\n` +
            `Delete it:  open-computer destroy ${name} --force`,
          );
        }
      }

      // A volume attached with --home-ref lives outside the agent directory.
      // Destroying the agent must not touch it, and must say so — otherwise
      // "destroyed" reads as "and its disks".
      if (record.home_disk && !path.resolve(record.home_disk).startsWith(agentDir(name) + path.sep)) {
        if (!isJsonMode()) info(`Home volume left in place: ${record.home_disk}`);
      }

      fs.rmSync(agentDir(name), { recursive: true, force: true });

      if (isJsonMode()) jsonOk({ name });
      else info(`Destroyed agent '${name}'.`);
    });

  program
    .command('rename <name> <newName>')
    .description("Rename an agent's directory and recorded paths; the guest itself is untouched")
    .action((name: string, newName: string) => {
      if (!agentExists(name)) jsonErr(`Agent '${name}' not found.`);
      // qemu.pid, the monitor socket and the qemu command line all embed the
      // directory, so a live agent would keep pointing at a path that moved.
      const record = readAgentJson(name);
      const vm = inspectVm({
        pidFile: pidfilePath(name), disk: record.disk, monitorSock: monitorSockPath(name),
      });
      if (vm.state === 'running' || vm.state === 'unknown') {
        jsonErr(`Agent '${name}' is running. Stop it first: open-computer down ${name}`);
      }
      try {
        const renamed = renameAgent(name, newName);
        if (isJsonMode()) {
          jsonOk({ from: name, name: renamed.name, desktop_url: `http://localhost:${renamed.app_port}` });
          return;
        }
        info(`Renamed '${name}' to '${renamed.name}'.`);
        info(`  Guest unchanged — same hostname, same home volume, desktop still on port ${renamed.app_port}.`);
      } catch (error) {
        jsonErr(error instanceof Error ? error.message : String(error));
      }
    });

  program
    .command('list')
    .description('List all agents and their status')
    .option('--usage', 'Include home volume capacity and used space (asks each running guest)')
    .action((opts: { usage?: boolean }) => {
      const names = listAgents();

      if (isJsonMode()) {
        const agents = names.map((entry) => {
          const data = readAgentJson(entry);
          const pf = pidfilePath(entry);
          const vm = inspectVm({ pidFile: pf, disk: data.disk, monitorSock: monitorSockPath(entry) });
          const running = vm.state === 'running';
          const pid = running ? vm.pid : undefined;
          const usage = opts.usage
            ? (() => {
                const capacity = data.home_disk ? imageSize(data.home_disk) : null;
                // Each agent has its own key; without this the ssh lookup uses
                // whichever key was set last and reports no usage at all.
                if (running) setSshKey(agentKeyPath(entry));
                const used = running ? homeUsed(data.ssh_port, VM_USER) : null;
                return { capacity, used, percent: usedPercent(used, capacity) };
              })()
            : undefined;
          return {
            name: data.name,
            status: vm.state,
            ...(vm.state === 'unknown' ? { lifecycle: vm.detail, disk_lock: vm.diskLock } : {}),
            harness: data.harness ?? 'pi',
            ssh_port: data.ssh_port,
            app_port: data.app_port,
            desktop_url: `http://localhost:${data.app_port}`,
            created: data.created,
            ...(pid !== null && pid !== undefined ? { pid } : {}),
            ...(usage ? { usage } : {}),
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
        const vm = inspectVm({
          pidFile: pidfilePath(entry), disk: data.disk, monitorSock: monitorSockPath(entry),
        });
        const status = vm.state;
        console.log(line([
          data.name,
          status,
          data.harness ?? 'pi',
          `:${data.ssh_port}`,
          `:${data.app_port}`,
          `http://localhost:${data.app_port}`,
        ]) + ` ${data.created.split('T')[0]}${vm.state === 'unknown' ? ` — ${vm.detail}` : ''}`);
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
