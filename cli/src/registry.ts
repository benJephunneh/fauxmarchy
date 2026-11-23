import * as fs from 'fs';
import * as path from 'path';
import {
  AGENTS_DIR, BASE_DIR, BASE_DISK, SSH_PORT_BASE, VNC_DISPLAY_BASE, APP_PORT_BASE,
} from './config.js';

export interface AgentJson {
  name: string;
  index: number;
  /** Main-session harness: pi (default), hermes, or omarchy. */
  harness?: string;
  ssh_port: number;
  vnc_display: number;
  vnc_port: number;
  app_port: number;
  disk: string;
  /** Base image fingerprint when this disk was created; a rebuild invalidates it. */
  base_id?: string;
  /**
   * The agent's own volume, mounted at /home inside the guest. Optional: agents
   * created before the split have none, and their /home stays on the system disk.
   */
  home_disk?: string;
  /** Per-agent SSH private key, injected into the guest at boot. */
  ssh_key: string;
  created: string;
}

export function agentDir(name: string): string {
  return path.join(AGENTS_DIR, name);
}

export function agentJsonPath(name: string): string {
  return path.join(agentDir(name), 'agent.json');
}

export function agentEnvPath(name: string): string {
  return path.join(agentDir(name), '.env');
}

/**
 * A cheap fingerprint of the base image file.
 *
 * An agent's system disk is an overlay whose backing file is `base.qcow2`. A bake
 * rewrites that file in place, so the overlay's clusters point into a different
 * image than the one they were created against — and QEMU does not check, because
 * no parent UUID is recorded. The guest then boots into a spinning hang with a
 * live sshd port and no banner, which reads as "the VM is slow" rather than "the
 * disks disagree".
 *
 * Size plus mtime is enough to notice a bake: a rebuild always rewrites the file.
 */
export function baseSignatureOf(file: string): string | null {
  try {
    const st = fs.statSync(file);
    // Seconds, not milliseconds: qcow2 mtime sub-second precision is noise, and a
    // fingerprint that differs from itself is worse than no guard at all.
    return `${st.size}:${Math.floor(st.mtimeMs / 1000)}`;
  } catch {
    return null;
  }
}

export function baseSignature(): string | null {
  return baseSignatureOf(BASE_DISK);
}

export function pidfilePath(name: string): string {
  return path.join(agentDir(name), 'qemu.pid');
}

export function monitorSockPath(name: string): string {
  return path.join(agentDir(name), 'qemu-monitor.sock');
}

export function agentKeyPath(name: string): string {
  return path.join(agentDir(name), 'id_ed25519');
}

export function basePidfile(): string {
  return path.join(BASE_DIR, 'qemu.pid');
}

export function baseMonitorSock(): string {
  return path.join(BASE_DIR, 'qemu-monitor.sock');
}

export function agentExists(name: string): boolean {
  return fs.existsSync(agentJsonPath(name));
}

export function readAgentJson(name: string): AgentJson {
  return JSON.parse(fs.readFileSync(agentJsonPath(name), 'utf8')) as AgentJson;
}

/** Edit an existing agent.json in place, leaving its other fields untouched. */
export function updateAgentJson(name: string, patch: Partial<AgentJson>): AgentJson {
  const current = readAgentJson(name);
  const next = { ...current, ...patch };
  fs.writeFileSync(agentJsonPath(name), JSON.stringify(next, null, 2) + '\n');
  return next;
}

export function nextIndex(): number {
  if (!fs.existsSync(AGENTS_DIR)) return 0;
  let max = -1;
  for (const entry of fs.readdirSync(AGENTS_DIR)) {
    const jsonPath = path.join(AGENTS_DIR, entry, 'agent.json');
    if (!fs.existsSync(jsonPath)) continue;
    try {
      const data = JSON.parse(fs.readFileSync(jsonPath, 'utf8')) as { index: number };
      if (data.index > max) max = data.index;
    } catch {
      // ignore malformed entries
    }
  }
  return max + 1;
}

export function writeAgentJson(name: string, index: number, harness = 'pi'): AgentJson {
  const dir = agentDir(name);
  const agent: AgentJson = {
    name,
    index,
    harness,
    ssh_port: SSH_PORT_BASE + index,
    vnc_display: VNC_DISPLAY_BASE + index,
    vnc_port: 5900 + VNC_DISPLAY_BASE + index,
    app_port: APP_PORT_BASE + index,
    disk: path.join(dir, 'disk.qcow2'),
    // Absent on agents created before the split; the up path tolerates that.
    home_disk: path.join(dir, 'home.qcow2'),
    ssh_key: agentKeyPath(name),
    // Which base image this disk was created against. A bake changes it, and the
    // overlay cannot survive that, so the up path refuses rather than hanging.
    base_id: baseSignature() ?? undefined,
    created: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
  };
  fs.writeFileSync(agentJsonPath(name), JSON.stringify(agent, null, 2) + '\n');
  return agent;
}

export function listAgents(): string[] {
  if (!fs.existsSync(AGENTS_DIR)) return [];
  return fs.readdirSync(AGENTS_DIR).filter((entry) =>
    fs.existsSync(path.join(AGENTS_DIR, entry, 'agent.json'))
  );
}
