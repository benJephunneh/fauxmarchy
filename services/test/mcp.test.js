// The MCP bridge must expose the same tools pi gets from services/extensions.
const test = require("node:test");
const assert = require("node:assert");
const path = require("path");

const { Client } = require("../interface-service/node_modules/@modelcontextprotocol/sdk/dist/cjs/client/index.js");
const { StdioClientTransport } = require("../interface-service/node_modules/@modelcontextprotocol/sdk/dist/cjs/client/stdio.js");

const SERVER = path.join(__dirname, "..", "dist", "mcp-server.cjs");

async function withClient(fn) {
  const transport = new StdioClientTransport({ command: process.execPath, args: [SERVER] });
  const client = new Client({ name: "oc-test", version: "0.0.0" }, { capabilities: {} });
  await client.connect(transport);
  try {
    return await fn(client);
  } finally {
    await client.close();
  }
}

test("mcp: lists the desktop tool surface", async () => {
  await withClient(async (client) => {
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name).sort();
    assert.ok(names.length >= 12, `expected the full tool set, got ${names.length}: ${names}`);
    for (const expected of ["app_list", "app_windows", "app_screenshot", "app_key", "bash", "open_browser"]) {
      assert.ok(names.includes(expected), `missing ${expected} (have ${names.join(", ")})`);
    }
    const w = tools.find((t) => t.name === "app_windows");
    assert.equal(w.inputSchema.type, "object", "typebox parameters survive as JSON Schema");
  });
});

test("mcp: an unknown tool is an error, not a crash", async () => {
  await withClient(async (client) => {
    const res = await client.callTool({ name: "nope", arguments: {} });
    assert.equal(res.isError, true);
    assert.match(res.content[0].text, /Unknown tool/);
  });
});

test("mcp: a real tool call round-trips", async () => {
  await withClient(async (client) => {
    const res = await client.callTool({ name: "app_list", arguments: {} });
    assert.notEqual(res.isError, true);
    assert.ok(res.content[0].text.length > 0);
  });
});
