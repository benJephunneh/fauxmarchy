import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { spawnSync } from 'child_process';
import { Command, Option } from 'commander';
import { VM_USER, ROOT } from '../config.js';
import {
  agentDir, agentExists, agentKeyPath, agentEnvPath, readAgentJson, updateAgentJson, listAgents,
  pidfilePath, monitorSockPath, renameAgent,
} from '../registry.js';
import { isRunning, inspectVm, killPid, removeMonitorSock, acquireVmOperationLock, waitForShutdown } from '../vm.js';
import { sshRun, setSshKey, scpTo } from '../ssh.js';
import { isJsonMode, jsonOk, jsonErr, info } from '../output.js';
import { execUpCommand, syncStateTool } from './control.js';
import { imageSize, homeUsed, usedPercent } from '../volume.js';
import type { Graphics } from '../vm.js';
import { createAgent, writeHarnessEnv, HARNESS_NAMES, normalizeHarness, displayHarness } from '../agent-factory.js';
import { installDirectory, verifyDirectory } from './install.js';
import { unloadAgent } from './control.js';
import { exportOperationalDirectory } from './recipe.js';
import { readLine, confirm } from '../confirm.js';

export { createAgent } from '../agent-factory.js';

function sha256(file: string): string {
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(file, 'r');
  const buffer = Buffer.allocUnsafe(1024 * 1024);
  try {
    let bytes: number;
    do {
      bytes = fs.readSync(fd, buffer, 0, buffer.length, null);
      if (bytes > 0) hash.update(buffer.subarray(0, bytes));
    } while (bytes > 0);
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
}

function rejectSymlinkComponents(target: string, label: string): string {
  const absolute = path.resolve(target);
  const parsed = path.parse(absolute);
  let current = parsed.root;
  for (const component of absolute.slice(parsed.root.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, component);
    try {
      if (fs.lstatSync(current).isSymbolicLink()) throw new Error(`${label} cannot pass through symbolic link '${current}'.`);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  return absolute;
}

function pathInside(parent: string, child: string): boolean {
  const relative = path.relative(path.resolve(parent), path.resolve(child));
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}

export function validatePreservationDestination(destination: string, label: string, sourceDirectory?: string): string {
  const absolute = rejectSymlinkComponents(destination, label);
  if (sourceDirectory && pathInside(sourceDirectory, absolute)) {
    throw new Error(`${label} cannot be inside the instance directory '${path.resolve(sourceDirectory)}'.`);
  }
  if (fs.existsSync(absolute)) {
    const stat = fs.lstatSync(absolute);
    if (!stat.isDirectory()) throw new Error(`${label} is not a directory: ${destination}`);
    if (fs.readdirSync(absolute).length) throw new Error(`Refusing to overwrite non-empty ${label.toLowerCase()}: ${destination}`);
  }
  return absolute;
}

function validatePreservationPaths(instanceDirectory: string, recipePath?: string, homePath?: string): void {
  const recipe = recipePath ? validatePreservationDestination(recipePath, 'Recipe preservation destination', instanceDirectory) : undefined;
  const home = homePath ? validatePreservationDestination(homePath, 'Home preservation destination', instanceDirectory) : undefined;
  if (recipe && home && (pathInside(recipe, home) || pathInside(home, recipe))) {
    throw new Error('Recipe and home preservation destinations must not overlap.');
  }
}

function verifyQcow(file: string): void {
  const result = spawnSync('qemu-img', ['check', '--force-share', file], { encoding: 'utf8' });
  if (result.status !== 0) throw new Error(`qemu-img check failed for ${file}: ${String(result.stderr || result.stdout || '').trim()}`);
}

export function preserveHomeVolume(source: string, destination: string): void {
  const resolved = validatePreservationDestination(destination, 'Home preservation destination');
  if (!fs.existsSync(resolved)) fs.mkdirSync(resolved, { recursive: true, mode: 0o700 });

  verifyQcow(source);
  const target = path.join(resolved, 'home.qcow2');
  const temporary = path.join(resolved, `.home-${process.pid}-${Date.now()}.qcow2`);
  fs.copyFileSync(source, temporary);
  try {
    const sourceDigest = sha256(source);
    const copiedDigest = sha256(temporary);
    if (sourceDigest !== copiedDigest) throw new Error('home volume SHA-256 differs between source and preserved copy');
    fs.renameSync(temporary, target);
    verifyQcow(target);
    fs.writeFileSync(path.join(resolved, 'SHA256SUMS'), `${copiedDigest}  home.qcow2\n`, { mode: 0o600 });
  } catch (error) {
    fs.rmSync(temporary, { force: true });
    throw error;
  }
}

export function registerAgentCommands(program: Command): void {
  program
    .command('create <name>')
    .description('Create a new instance (unloaded unless --load or --open is used)')
    .option('-l, --load', 'Load after creation')
    .option('-o, --open', 'Load and open after creation')
    .addOption(new Option('--no-start', 'Legacy spelling for unloaded creation').hideHelp())
    .option('-r, --recipe <path>', 'Create from an operational recipe directory')
    .option('--dev', 'Mount services/ via 9p (dev mode)')
    .option('-g, --graphics <mode>', 'gl | vnc | none')
    .option('--harness <name>', 'Main-session harness: native | pi | hermes | codex', 'codex')
    .option('--home <path>', 'Copy an existing home volume into the new agent')
    .option('--home-ref <path>', 'Attach an existing home volume where it lives, without copying it')
    .action((name: string, opts: { load?: boolean; open?: boolean; recipe?: string; dev?: boolean; graphics?: Graphics; harness?: string; home?: string; homeRef?: string }) => {
      if (opts.graphics && !['gl', 'vnc', 'none'].includes(opts.graphics)) jsonErr(`Unknown graphics mode '${opts.graphics}'. Choose gl, vnc or none.`);
      if (opts.recipe && (opts.home || opts.homeRef)) jsonErr('Combining --recipe with an existing home volume is unsupported; choose one source of instance state.');
      const agent = createAgent(name, { graphics: opts.graphics, harness: opts.harness, home: opts.home, homeRef: opts.homeRef });
      const { ssh_port, vnc_port, app_port } = agent;
      const desktop = `http://localhost:${app_port}`;
      const requestedLoad = opts.load === true || opts.open === true;

      if (opts.recipe) {
        try {
          installDirectory(opts.recipe, name, {
            graphics: opts.graphics,
            harness: opts.harness,
            allowFreshExisting: true,
            report: false,
          });
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          let state = 'partially created and its state could not be inspected';
          if (agentExists(name)) {
            const partial = readAgentJson(name);
            const vm = inspectVm({ pidFile: pidfilePath(name), disk: partial.disk, monitorSock: monitorSockPath(name) });
            state = vm.state === 'running'
              ? 'partially created and remains loaded'
              : vm.state === 'stopped'
                ? 'partially created and is unloaded'
                : `partially created with unresolved runtime state (${vm.detail})`;
          }
          jsonErr(`${message} Recipe creation failed; '${name}' is ${state}. No automatic deletion was attempted.`);
        }
        if (!requestedLoad) unloadAgent(name);
      } else if (requestedLoad) {
        if (!execUpCommand(name, { dev: opts.dev ?? false, graphics: opts.graphics })) {
          jsonErr(`Could not load '${name}'.`);
        }
      }

      if (!requestedLoad) {
        if (isJsonMode()) {
          jsonOk({ name, index: agent.index, ssh_port, vnc_port, app_port, desktop_url: desktop, started: false });
        } else {
          info(`Created agent '${name}':`);
          info(`  SSH:      ssh -i ${agentKeyPath(name)} -p ${ssh_port} ${VM_USER}@localhost`);
          info(`  Desktop:  ${desktop}`);
          info('');
          info(`Load with: fauxmarchy load ${name}`);
        }
        return;
      }

      const started = isRunning(pidfilePath(name));

      if (opts.open) {
        const launched = spawnSync(`${ROOT}/scripts/window.sh`, [name], { stdio: 'ignore' });
        if (launched.status !== 0) jsonErr(`Could not open '${name}'. Use --browser with open or open the desktop URL directly.`);
      }

      if (isJsonMode()) {
        jsonOk({ name, index: agent.index, ssh_port, vnc_port, app_port, desktop_url: desktop, loaded: started, opened: opts.open === true });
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
        jsonErr(`Agents exist (${existing.join(', ')}); pass a name: fauxmarchy start ${existing[0]}`);
      }
      if (creating) createAgent(target, { harness: opts.harness ?? 'codex' });

      const data = readAgentJson(target);
      if (!isRunning(pidfilePath(target))) {
        if (!execUpCommand(target, { dev: false })) {
          jsonErr(`Could not start '${target}'.`);
        }
      }

      const desktop = `http://localhost:${data.app_port}`;
      if (isJsonMode()) {
        jsonOk({ name: target, created: creating, harness: data.harness ?? 'codex', desktop_url: desktop, window: opts.window !== false });
        return;
      }
      if (creating) info(`Created agent '${target}' on the ${displayHarness(data.harness ?? 'codex')} harness.`);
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
    .command('delete <name>')
    .description('Delete an instance after verified preservation choices and confirmation')
    .option('--export-recipe <path>', 'Preserve a verified operational recipe directory')
    .option('--keep-home <path>', 'Preserve the home volume in a directory containing home.qcow2 and SHA256SUMS')
    .action((name: string, opts: { exportRecipe?: string; keepHome?: string }) => {
      if (!agentExists(name)) jsonErr(`Agent '${name}' not found.`);
      if (isJsonMode()) jsonErr('delete requires interactive preservation and final confirmation; use legacy destroy for machine-managed compatibility.');

      const release = acquireVmOperationLock(pidfilePath(name));
      if (!release) jsonErr(`Cannot delete '${name}' safely: another lifecycle operation is in progress or unresolved.`);
      let failure: unknown;
      try {
        const record = readAgentJson(name);
        const sourceHome = record.home_disk && fs.existsSync(record.home_disk)
          ? record.home_disk
          : path.join(agentDir(name), 'home.qcow2');
        let recipePath = opts.exportRecipe;
        let homePath = opts.keepHome;
        if (!recipePath && confirm('Export recipe?')) {
          recipePath = readLine('Destination:', ' ').trim();
          if (!recipePath) throw new Error('A recipe destination is required when preservation is selected.');
        }
        if (!homePath && confirm('Preserve home volume?')) {
          homePath = readLine('Destination:', ' ').trim();
          if (!homePath) throw new Error('A home preservation destination is required when preservation is selected.');
        }
        if (homePath && !fs.existsSync(sourceHome)) throw new Error(`Agent '${name}' has no separate home volume to preserve.`);
        validatePreservationPaths(agentDir(name), recipePath, homePath);

        // The lifecycle reservation prevents a concurrent load from starting
        // between this check, the final confirmation and preservation.
        const status = inspectVm({ pidFile: pidfilePath(name), disk: record.disk, monitorSock: monitorSockPath(name) });
        if (status.state === 'unknown') throw new Error(`Cannot delete '${name}' safely: ${status.detail}`);
        if (recipePath && status.state !== 'running') throw new Error(`Cannot export recipe from '${name}'; load it first so its selected state is available.`);
        if (!confirm(`Delete instance '${name}'?`)) {
          info('Operation cancelled. No changes made.');
          return;
        }

        if (recipePath) {
          setSshKey(agentKeyPath(name));
          if (!syncStateTool(name)) throw new Error(`Could not deploy the current state tool into '${name}'.`);
          exportOperationalDirectory(record, recipePath, true, name);
          verifyDirectory(recipePath, name);
          info(`Verified recipe preserved at ${recipePath}`);
        }
        if (status.state === 'running' && !waitForShutdown(pidfilePath(name), monitorSockPath(name), record.ssh_port)) {
          throw new Error(`Could not verify shutdown of '${name}'; tracking metadata was retained.`);
        }
        if (homePath) {
          preserveHomeVolume(sourceHome, homePath);
          info(`Verified home volume preserved at ${homePath}`);
        }
        fs.rmSync(agentDir(name), { recursive: true, force: true });
      } catch (error) {
        failure = error;
      } finally {
        release!();
      }
      if (failure) jsonErr(failure instanceof Error ? failure.message : String(failure));
      info(`Deleted instance '${name}'.`);
    });

  program
    .command('destroy <name>')
    .description('Delete an agent and its disks')
    .option('--keep-home <path>', "Move the agent's home volume there instead of deleting it")
    .option('--force', 'Delete the home volume too (logins, files, plugin state)')
    .action((name: string, opts: { keepHome?: string; force?: boolean }) => {
      if (!agentExists(name)) jsonErr(`Agent '${name}' not found.`);

      const release = acquireVmOperationLock(pidfilePath(name));
      if (!release) jsonErr(`Cannot destroy '${name}' safely: another lifecycle operation is in progress or unresolved.`);
      let failure: unknown;
      try {
        const record = readAgentJson(name);
        const pf = pidfilePath(name);
        const vm = inspectVm({ disk: record.disk, pidFile: pf, monitorSock: monitorSockPath(name) });
        if (vm.state === 'unknown') {
          throw new Error(`Cannot destroy '${name}' safely: ${vm.detail}`);
        }
        if (vm.state === 'running') {
          if (!isJsonMode()) info(`Agent '${name}' is running — killing it first...`);
          if (!killPid(pf, record.disk, monitorSockPath(name))) {
            throw new Error(`Could not verify termination of '${name}'; its volumes were left in place.`);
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
            throw new Error(
              `Agent '${name}' has a home volume — its logins, files and plugin state live there.\n` +
              `Keep it:    fauxmarchy destroy ${name} --keep-home ./${name}-home.qcow2\n` +
              `Delete it:  fauxmarchy destroy ${name} --force`,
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
      } catch (error) {
        failure = error;
      } finally {
        release!();
      }
      if (failure) jsonErr(failure instanceof Error ? failure.message : String(failure));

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
        jsonErr(`Agent '${name}' is running. Stop it first: fauxmarchy unload ${name}`);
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
            graphics: data.graphics ?? null,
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
        info('No agents yet. Create one with: fauxmarchy create <name>');
        return;
      }

      const widthsWithGraphics = { name: 16, status: 8, harness: 9, graphics: 8, ssh: 8, app: 8, desktop: 26 };
      const lineWithGraphics = (cells: string[]) => cells
        .map((c, i) => c.padEnd(Object.values(widthsWithGraphics)[i]))
        .join(' ');
      console.log(lineWithGraphics(['NAME', 'STATUS', 'HARNESS', 'GRAPHICS', 'SSH', 'APP', 'DESKTOP']) + ' CREATED');
      console.log(lineWithGraphics(['----', '------', '-------', '-------', '---', '---', '-------']) + ' -------');

      for (const entry of names) {
        const data = readAgentJson(entry);
        const vm = inspectVm({
          pidFile: pidfilePath(entry), disk: data.disk, monitorSock: monitorSockPath(entry),
        });
        const status = vm.state;
        console.log(lineWithGraphics([
          data.name,
          status,
          displayHarness(data.harness),
          data.graphics ?? 'unspecified',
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
    .description('Show or change the harness that runs an agent (native, pi, hermes, codex)')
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
          info(`${name}: harness is ${displayHarness(current)}`);
          info('Change it with: fauxmarchy harness <name> <native|pi|hermes|codex> --restart');
        }
        return;
      }

      const normalized = normalizeHarness(harness);
      if (!HARNESS_NAMES.includes(normalized)) {
        jsonErr(`Unknown harness '${harness}'. Choose one of: native, pi, hermes, codex (omarchy is retained as a legacy alias).`);
        return;
      }

      const running = isRunning(pidfilePath(name));
      updateAgentJson(name, { harness: normalized });
      writeHarnessEnv(name, normalized);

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
        jsonOk({ name, harness: normalized, previous: current, running, restarted });
        return;
      }

      info(`${name}: harness ${displayHarness(current)} → ${displayHarness(normalized)}`);
      if (restarted) {
        info('Service restarted; the next prompt runs on the new harness.');
      } else if (running) {
        info('Takes effect on the next service restart (add --restart, or restart the guest).');
      }
    });
}
