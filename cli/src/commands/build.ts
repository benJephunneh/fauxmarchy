import * as fs from 'fs';
import * as path from 'path';
import { spawnSync } from 'child_process';
import { Command } from 'commander';
import {
  SERVICE_DIR, SETUP_DIR, VM_USER, VM_HOME, VM_UID, BASE_DISK, BASE_DIR, BASE_MANIFEST,
  SSH_PORT_BASE, APP_PORT_BASE,
} from '../config.js';
import { basePidfile, baseMonitorSock, listAgents, readAgentJson } from '../registry.js';
import { imageStamp } from '../stamp.js';
import { fetchBaseImage, provisionBaseImage, ensureBaseKey } from './base.js';
import {
  inspectVm, startVm, waitForShutdown, qemuImgConvert,
  fileSize, formatBytes, credentialPayload,
} from '../vm.js';
import { sshRun, scpTo, waitForSsh, setSshKey } from '../ssh.js';
import { jsonErr, info } from '../output.js';

const BASE_SSH_PORT = SSH_PORT_BASE - 1;
const BASE_APP_PORT = APP_PORT_BASE - 1;

// Keep the upload and in-guest verification lists coupled. These helpers are
// read at tool-use time, long after the bundle was produced; omitting one here
// makes a successful bake fail only when that capability is first used.
export const SUPPORTING_UTILS = [
  'cdp-eval.js',
  'cdp-input.js',
  'cdp-fill.js',
  'browser-harvest.js',
  'html-to-markdown.js',
] as const;

export function registerBuildCommand(program: Command, parent: Command = program, hidden = false): void {
  parent
    .command('build', { hidden })
    .description('Bundle services and bake them into the base image (production build)')
    .action(() => {
      const pf = basePidfile();
      const baseVm = inspectVm({ pidFile: pf, disk: BASE_DISK });
      if (baseVm.state === 'unknown') {
        jsonErr(`Base image state is unresolved; refusing to rebuild: ${baseVm.detail}`);
      }
      if (baseVm.state === 'running') {
        jsonErr('Base image is already running. Shut it down first (fauxmarchy image unload).');
      }

      // Every agent overlay read-locks base.qcow2, so a bake cannot open it for
      // writing. QEMU's error for that names a lock and not a cause, and the build
      // then dies later at SSH — so say what it is, and who has to stop.
      const unresolvedAgents = listAgents().filter((name) => {
        const agent = readAgentJson(name);
        return inspectVm({
          pidFile: `${path.dirname(agent.disk)}/qemu.pid`, disk: agent.disk,
        }).state === 'unknown';
      });
      if (unresolvedAgents.length > 0) {
        jsonErr(`Agent state is unresolved: ${unresolvedAgents.join(', ')}. Refusing to rebuild any disk.`);
      }
      const runningAgents = listAgents().filter((name) => {
        const agent = readAgentJson(name);
        return inspectVm({
          pidFile: `${path.dirname(agent.disk)}/qemu.pid`, disk: agent.disk,
        }).state === 'running';
      });
      if (runningAgents.length > 0) {
        jsonErr(
          `Agents are running: ${runningAgents.join(', ')}.\n` +
          'Their disks are overlays on the base image, so it cannot be opened for writing.\n' +
          `Stop them first: ${runningAgents.map((a) => `fauxmarchy unload ${a}`).join(' && ')}`,
        );
      }

      // A fresh clone has no guest image. Downloading the pinned one here means
      // `build` is the whole install path, instead of failing on a missing file
      // and leaving the user to discover a second command.
      if (!fs.existsSync(BASE_DISK)) {
        info('=== Fetching the pinned Omarchy image ===');
        fetchBaseImage();
        info('');
      }

      // ── 1. Bundle ──────────────────────────────────────────────────────────
      info('=== Bundling interface-service ===');
      const buildResult = spawnSync('bash', [path.join(SERVICE_DIR, 'build.sh')], {
        stdio: 'inherit',
        cwd: SERVICE_DIR,
      });
      if (buildResult.status !== 0) jsonErr('Build script failed.');

      const bundle = path.join(SERVICE_DIR, 'dist', 'interface-service.cjs');
      if (!fs.existsSync(bundle)) jsonErr(`Build failed: ${bundle} not found.`);

      // ── 2. Start base image ────────────────────────────────────────────────
      info('=== Starting base image ===');
      const sock = baseMonitorSock();
      const baseKey = path.join(BASE_DIR, 'id_ed25519');
      // A fresh clone has no keypair: it is gitignored on purpose (never commit
      // a private key), so it must be generated before the .pub is read.
      ensureBaseKey();
      setSshKey(baseKey);
      if (!startVm({
        disk: BASE_DISK,
        sshPort: BASE_SSH_PORT, appPort: BASE_APP_PORT,
        pidFile: pf, monitorSock: sock,
        credential: credentialPayload(fs.readFileSync(`${baseKey}.pub`, 'utf8')),
        graphics: 'gl',
        dev: false,
      })) {
        jsonErr('Could not start the base image for provisioning.');
      }

      info('  Waiting for SSH...');
      if (!waitForSsh(BASE_SSH_PORT, VM_USER, 30, 2)) {
        jsonErr('Timed out waiting for base image SSH.');
      }

      // ── 2b. Provision ──────────────────────────────────────────────────────
      // The published Omarchy image is stock: tiled windows, its own key repeat,
      // no wayvnc, no harness, an updater that rolls forward. Provisioning is
      // what makes it Fauxmarchy, so a build that skipped it would hand a fresh
      // clone something that is not this product.
      provisionBaseImage();
      info('');

      // ── 3. Bake into base image ────────────────────────────────────────────
      info('=== Baking into base image ===');

      sshRun(BASE_SSH_PORT, VM_USER,
        'sudo mkdir -p /opt/open-computer/interface-service/utils /opt/open-computer/extensions /opt/open-computer/public /opt/open-computer/memory-manager/public && sudo rm -rf /opt/open-computer/interface-service /opt/open-computer/html-to-markdown',
      );

      info('  Uploading bundles...');
      scpTo(BASE_SSH_PORT, VM_USER, bundle, '/tmp/interface-service.cjs');
      sshRun(BASE_SSH_PORT, VM_USER, 'sudo mv /tmp/interface-service.cjs /opt/open-computer/interface-service.cjs');

      const html2md = path.join(SERVICE_DIR, 'dist', 'html-to-markdown.cjs');
      if (fs.existsSync(html2md)) {
        scpTo(BASE_SSH_PORT, VM_USER, html2md, '/tmp/html-to-markdown.cjs');
        sshRun(BASE_SSH_PORT, VM_USER, 'sudo mv /tmp/html-to-markdown.cjs /opt/open-computer/html-to-markdown.cjs');
      }

      // Desktop tools over MCP, so harnesses other than pi get the same surface.
      const mcpServer = path.join(SERVICE_DIR, 'dist', 'mcp-server.cjs');
      if (fs.existsSync(mcpServer)) {
        scpTo(BASE_SSH_PORT, VM_USER, mcpServer, '/tmp/mcp-server.cjs');
        sshRun(BASE_SSH_PORT, VM_USER, 'sudo mv /tmp/mcp-server.cjs /opt/open-computer/mcp-server.cjs');
      }

      info('  Uploading supporting files...');
      // The bundle ships a utils/ directory that the guest does not have yet on a
      // fresh image, and `mv` into a missing directory fails silently because
      // sshRun reports failure instead of throwing. Create it, then check every
      // step: these files are only ever touched at tool-use time, so a silently
      // skipped upload surfaces much later as a helper that does not exist.
      const utilsDir = '/opt/open-computer/interface-service/utils';
      const mk = sshRun(BASE_SSH_PORT, VM_USER, `sudo mkdir -p ${utilsDir}`);
      if (!mk.ok) jsonErr(`Could not create ${utilsDir} in the guest`);
      for (const f of SUPPORTING_UTILS) {
        const src = path.join(SERVICE_DIR, 'dist', 'interface-service', 'utils', f);
        if (!fs.existsSync(src)) jsonErr(`Bundled helper missing: ${src}`);
        scpTo(BASE_SSH_PORT, VM_USER, src, `/tmp/${f}`);
        const mv = sshRun(BASE_SSH_PORT, VM_USER, `sudo mv /tmp/${f} ${utilsDir}/${f}`);
        if (!mv.ok) jsonErr(`Could not install ${utilsDir}/${f}`);
      }

      info('  Uploading oc-state...');
      // The manifest tool ships with the image so a fresh agent can record state
      // before anything else exists on it, and so the CLI, the service and the MCP
      // tools all run one implementation.
      const ocState = path.join(SERVICE_DIR, 'state', 'oc-state.js');
      if (!fs.existsSync(ocState)) jsonErr(`oc-state missing: ${ocState}`);
      scpTo(BASE_SSH_PORT, VM_USER, ocState, '/tmp/oc-state.js');
      const instal = sshRun(
        BASE_SSH_PORT, VM_USER,
        'sudo install -m755 /tmp/oc-state.js /opt/open-computer/oc-state.js && sudo ln -sf /opt/open-computer/oc-state.js /usr/local/bin/oc-state',
      );
      if (!instal.ok) jsonErr('Could not install oc-state in the guest');

      // The machine's identity, written only by a bake. oc-state compares this to
      // the baseline: deploying the app is not a new machine, baking is.
      const meta = fs.existsSync(BASE_MANIFEST)
        ? JSON.parse(fs.readFileSync(BASE_MANIFEST, 'utf8'))
        : {};
      const stamp = imageStamp(meta);
      const stamped = sshRun(
        BASE_SSH_PORT, VM_USER,
        `sudo mkdir -p /etc/open-computer && printf '%s\\n' ${JSON.stringify(stamp)} | sudo tee /etc/open-computer/image >/dev/null`,
      );
      if (!stamped.ok) jsonErr('Could not write the image stamp (/etc/open-computer/image)');

      info('  Uploading extensions...');
      for (const f of fs.readdirSync(path.join(SERVICE_DIR, 'extensions'))) {
        if (!f.endsWith('.ts')) continue;
        const src = path.join(SERVICE_DIR, 'extensions', f);
        scpTo(BASE_SSH_PORT, VM_USER, src, `/tmp/${f}`);
        sshRun(BASE_SSH_PORT, VM_USER, `sudo mv /tmp/${f} /opt/open-computer/extensions/${f}`);
      }

      info('  Uploading memory-manager...');
      const mmCjs = path.join(SERVICE_DIR, 'dist', 'memory-manager', 'memory-manager.cjs');
      const mmStart = path.join(SERVICE_DIR, 'dist', 'memory-manager', 'start.sh');
      scpTo(BASE_SSH_PORT, VM_USER, mmCjs, '/tmp/memory-manager.cjs');
      scpTo(BASE_SSH_PORT, VM_USER, mmStart, '/tmp/memory-manager-start.sh');
      sshRun(BASE_SSH_PORT, VM_USER,
        'sudo mv /tmp/memory-manager.cjs /opt/open-computer/memory-manager/memory-manager.cjs && sudo mv /tmp/memory-manager-start.sh /opt/open-computer/memory-manager/start.sh && sudo chmod +x /opt/open-computer/memory-manager/start.sh',
      );

      const mmPublicDir = path.join(SERVICE_DIR, 'dist', 'memory-manager', 'public');
      if (fs.existsSync(mmPublicDir)) {
        for (const f of fs.readdirSync(mmPublicDir)) {
          const src = path.join(mmPublicDir, f);
          if (!fs.statSync(src).isFile()) continue;
          scpTo(BASE_SSH_PORT, VM_USER, src, `/tmp/mm-${f}`);
          sshRun(BASE_SSH_PORT, VM_USER, `sudo mv /tmp/mm-${f} /opt/open-computer/memory-manager/public/${f}`);
        }
      }

      info('  Uploading public (UI)...');
      const publicDir = path.join(SERVICE_DIR, 'dist', 'public');
      if (fs.existsSync(publicDir)) {
        for (const f of fs.readdirSync(publicDir)) {
          const src = path.join(publicDir, f);
          if (!fs.statSync(src).isFile()) continue;
          scpTo(BASE_SSH_PORT, VM_USER, src, `/tmp/ui-${f}`);
          sshRun(BASE_SSH_PORT, VM_USER, `sudo mv /tmp/ui-${f} /opt/open-computer/public/${f}`);
        }
      }

      info('  Uploading startup script...');
      scpTo(BASE_SSH_PORT, VM_USER, path.join(SERVICE_DIR, 'start-service.sh'), '/tmp/start-service.sh');
      sshRun(BASE_SSH_PORT, VM_USER,
        'sudo mv /tmp/start-service.sh /opt/open-computer/start-service.sh && sudo chmod +x /opt/open-computer/start-service.sh',
      );

      info('  Updating systemd units...');
      const openComputerUnit = `[Unit]
Description=open-computer orchestration service
After=graphical-session.target wayvnc.service
Wants=wayvnc.service

[Service]
Type=simple
User=${VM_USER}
WorkingDirectory=/opt/open-computer
ExecStart=/opt/open-computer/start-service.sh
Restart=always
RestartSec=3
# Written per agent by the CLI before the guest starts; the leading '-' keeps
# the unit valid when an agent has no env file (harness then defaults to pi).
EnvironmentFile=-${VM_HOME}/agent.env
Environment=HOME=${VM_HOME}
Environment=XDG_RUNTIME_DIR=/run/user/${VM_UID}
Environment=WAYLAND_DISPLAY=wayland-1
Environment=PORT=8080

[Install]
WantedBy=multi-user.target`;

      const mmUnit = `[Unit]
Description=Memory Manager Web UI
After=network.target

[Service]
Type=simple
User=${VM_USER}
WorkingDirectory=/opt/open-computer/memory-manager
ExecStart=/opt/open-computer/memory-manager/start.sh
Restart=always
RestartSec=3
Environment=HOME=${VM_HOME}
Environment=PORT=8090

[Install]
WantedBy=multi-user.target`;

      const writeUnit = (content: string, dest: string): void => {
        const escaped = content.replace(/'/g, "'\\''");
        sshRun(BASE_SSH_PORT, VM_USER, `echo '${escaped}' | sudo tee ${dest} > /dev/null`);
      };

      writeUnit(openComputerUnit, '/etc/systemd/system/open-computer.service');
      writeUnit(mmUnit, '/etc/systemd/system/memory-manager.service');

      sshRun(BASE_SSH_PORT, VM_USER,
        'sudo systemctl daemon-reload && sudo systemctl enable open-computer memory-manager && sudo systemctl restart open-computer memory-manager',
      );

      // ── 3b. Assert the image really has what the agent runs ────────────────
      // Every step above reports `{ ok }` and none of them threw, so a bake can
      // finish green with a staging step dropped. Check the artifacts in the
      // guest before shutting it down: these are read at tool-use time, long
      // after the build has been forgotten.
      info('  Verifying installed artifacts...');
      const required = [
        '/opt/open-computer/interface-service.cjs',
        '/opt/open-computer/mcp-server.cjs',
        '/opt/open-computer/start-service.sh',
        '/opt/open-computer/public/index.html',
        '/opt/open-computer/public/theme-omarchy.css',
        ...SUPPORTING_UTILS.map((f) => `${utilsDir}/${f}`),
      ];
      const check = sshRun(BASE_SSH_PORT, VM_USER,
        `for f in ${required.join(' ')}; do [ -f "$f" ] || echo "MISSING $f"; done; true`,
        { silent: true });
      if (!check.ok) jsonErr('Could not verify installed artifacts in the guest');
      const missing = check.output.split('\n').filter((l) => l.startsWith('MISSING '));
      if (missing.length) jsonErr(`Bake incomplete:\n  ${missing.join('\n  ')}`);

      // ── 3c. Prove it serves, not just that the files landed ────────────────
      // A file on disk says nothing: a bundle can be present and still crash on
      // start, a unit can be installed and still fail, an MCP server can exist
      // and still be unregistered. Start the real service in the guest, wait for
      // a real HTTP answer, then stop it and confirm the port is gone — so a
      // successful build means a created agent is likely to work, not merely
      // well-populated.
      info('  Starting the service and waiting for a response...');
      const smoke = sshRun(BASE_SSH_PORT, VM_USER, [
        'sudo systemctl start open-computer',
        'for i in $(seq 1 90); do',
        '  if curl -fsS -m 2 http://127.0.0.1:8080/api/v1/ping >/dev/null 2>&1; then echo PING_OK; break; fi',
        '  sleep 1',
        'done',
        'curl -fsS -m 2 http://127.0.0.1:8080/api/v1/ping >/dev/null 2>&1 || echo NO_RESPONSE',
        'sudo systemctl stop open-computer',
        'sleep 2',
        "systemctl is-active --quiet open-computer && echo STILL_RUNNING || echo STOPPED_OK",
        'journalctl -u open-computer -n 200 --no-pager 2>/dev/null | grep -ciE "error|exception|ELOOP" || true',
      ].join('\n'), { silent: true });
      if (!smoke.ok) jsonErr('Could not run the in-guest smoke test');
      if (/NO_RESPONSE/.test(smoke.output)) {
        jsonErr('The interface service did not answer on :8080 — the image would boot to a dead desktop.');
      }
      if (/STILL_RUNNING/.test(smoke.output)) {
        jsonErr('The interface service did not stop cleanly.');
      }
      if (!/PING_OK/.test(smoke.output)) jsonErr('The interface service never answered /api/v1/ping.');

      // ── 4. Shut down ───────────────────────────────────────────────────────
      info('');
      info('=== Shutting down base image ===');
      if (!waitForShutdown(pf, sock, BASE_SSH_PORT)) {
        jsonErr('Could not verify base-image shutdown; refusing to rewrite the base disk.');
      }

      // ── 5. Compact ─────────────────────────────────────────────────────────
      info('=== Compacting base image ===');
      const before = fileSize(BASE_DISK);
      const tmp = `${BASE_DISK}.tmp`;
      qemuImgConvert(BASE_DISK, tmp);
      fs.renameSync(tmp, BASE_DISK);
      const after = fileSize(BASE_DISK);
      info(`  Before: ${formatBytes(before)}  After: ${formatBytes(after)}`);

      info('');
      info('=== Build complete ===');
      info(`  Base image: ${BASE_DISK}`);
    });
}
