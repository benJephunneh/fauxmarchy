/**
 * Exposes this sandbox's desktop tools over MCP.
 *
 * pi loads `services/extensions/*.ts` through its own extension API, and that
 * API is exactly one method — `registerTool` — so the same extension files can
 * be collected here and served to any MCP-speaking harness. Hermes sees the
 * identical tool set without a second implementation of anything.
 *
 * Bundled to /opt/open-computer/mcp-server.cjs and registered once at
 * provisioning with `hermes mcp add open-computer --command node --args ...`.
 */

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";

import askUser from "../../extensions/ask-user";
import saveDeliverable from "../../extensions/save-deliverable";
import openBrowser from "../../extensions/open-browser";
import browserAgent from "../../extensions/browser-agent";
import browserCdp from "../../extensions/browser-cdp";
import visibleBash from "../../extensions/visible-bash";
import desktopApps from "../../extensions/desktop-apps";
import recordState from "../../extensions/record-state";
import mailTools from "../../extensions/mail";
import vaultTools from "../../extensions/vault";

type PiTool = {
  name: string;
  description?: string;
  parameters?: unknown;
  execute: (
    toolCallId: string,
    params: any,
    signal?: AbortSignal,
    onUpdate?: unknown,
    ctx?: unknown,
  ) => Promise<unknown> | unknown;
};

const tools = new Map<string, PiTool>();

// The whole pi extension surface this repo uses: registerTool, plus a few
// no-ops in case an extension ever probes for them.
const shim = {
  registerTool(tool: PiTool) {
    tools.set(tool.name, tool);
  },
  registerCommand() {},
  registerShortcut() {},
  registerFlag() {},
  on() {},
  log() {},
  cwd: process.env.HOME || "/home/omarchy",
} as any;

for (const ext of [
  askUser,
  saveDeliverable,
  openBrowser,
  browserAgent,
  browserCdp,
  visibleBash,
  desktopApps,
  recordState,
  mailTools,
  vaultTools,
]) {
  if (typeof ext === "function") ext(shim);
}

function toMcpResult(raw: unknown): any {
  if (raw && typeof raw === "object" && Array.isArray((raw as any).content)) {
    const r = raw as any;
    return { content: r.content, ...(r.isError ? { isError: true } : {}) };
  }
  if (typeof raw === "string") {
    return { content: [{ type: "text", text: raw }] };
  }
  return { content: [{ type: "text", text: JSON.stringify(raw ?? null, null, 2) }] };
}

const server = new Server(
  { name: "open-computer-desktop", version: "1.0.0" },
  { capabilities: { tools: {} } },
);

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [...tools.values()].map((t) => ({
    name: t.name,
    description: t.description || t.name,
    inputSchema: (t.parameters as any) || { type: "object", properties: {} },
  })),
}));

server.setRequestHandler(CallToolRequestSchema, async (req) => {
  const tool = tools.get(req.params.name);
  if (!tool) {
    return {
      content: [{ type: "text", text: `Unknown tool: ${req.params.name}` }],
      isError: true,
    };
  }
  try {
    const raw = await tool.execute(`mcp-${Date.now()}`, req.params.arguments ?? {});
    return toMcpResult(raw);
  } catch (err: any) {
    return {
      content: [{ type: "text", text: `${tool.name} failed: ${err?.message || err}` }],
      isError: true,
    };
  }
});

async function main() {
  await server.connect(new StdioServerTransport());
  // stderr only: stdout carries the protocol.
  console.error(`[mcp] serving ${tools.size} tools: ${[...tools.keys()].join(", ")}`);
}

main().catch((err) => {
  console.error(`[mcp] fatal: ${err?.message || err}`);
  process.exit(1);
});
