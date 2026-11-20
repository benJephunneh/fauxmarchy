// Adapter contract tests: the shapes Hermes emits, and what the hypervisor gets.
const test = require("node:test");
const assert = require("node:assert");
const path = require("path");

const hermes = require("../interface-service/harnesses/hermes");
const codex = require("../interface-service/harnesses/codex");
const omarchy = require("../interface-service/harnesses/omarchy");
const pi = require("../interface-service/harnesses/pi");
const registry = require("../interface-service/harnesses");

test("hermes argv: one shot with stream-json, prompt last", () => {
  const { cmd, args } = hermes.build({ prompt: "open the browser", model: "x/y" });
  assert.equal(cmd, "hermes");
  assert.deepEqual(args.slice(0, 4), ["chat", "--format", "stream-json", "--yolo"]);
  assert.ok(args.includes("--resume") === false);
  assert.ok(args.includes("-m"));
  assert.equal(args[args.length - 2], "-q");
  assert.equal(args[args.length - 1], "open the browser");
});

test("hermes argv: resume id becomes --resume", () => {
  const { args } = hermes.build({ prompt: "again", resumeId: "sess-1" });
  const i = args.indexOf("--resume");
  assert.ok(i > -1);
  assert.equal(args[i + 1], "sess-1");
});

test("hermes: text delta maps to the hypervisor's message_update", () => {
  const ev = hermes.translate({ type: "text", text: "Hello" });
  assert.equal(ev.type, "message_update");
  assert.equal(ev.assistantMessageEvent.type, "text_delta");
  assert.equal(ev.assistantMessageEvent.delta, "Hello");
});

test("hermes: tool_use/tool_result map to tool_execution_*", () => {
  const start = hermes.translate({ type: "tool_use", name: "bash", input: { command: "ls" } });
  assert.equal(start.type, "tool_execution_start");
  assert.equal(start.toolName, "bash");
  assert.deepEqual(start.args, { command: "ls" });

  const end = hermes.translate({
    type: "tool_result", name: "bash", output: "a.txt", is_error: false,
  });
  assert.equal(end.type, "tool_execution_end");
  assert.equal(end.result.content[0].text, "a.txt");
  assert.equal(end.isError, false);
});

test("hermes: result carries usage and the resume id", () => {
  const raw = {
    type: "result", session_id: "abc", exit_code: 0, text: "done",
    tokens: { input: 10, output: 20 },
  };
  const ev = hermes.translate(raw);
  assert.equal(ev.type, "message_end");
  assert.deepEqual(ev.usage, { input_tokens: 10, output_tokens: 20 });
  assert.equal(hermes.resumeIdFrom(raw), "abc");
});

test("hermes: unknown events are dropped, not forwarded", () => {
  assert.equal(hermes.translate({ type: "reasoning" }), null);
  assert.equal(hermes.translate({ type: "system" }).type, "message_start");
});

test("omarchy adapter defers to the launcher's harness table", () => {
  const { cmd, args } = omarchy.build({ prompt: "review this" });
  assert.equal(cmd, "omarchy");
  assert.deepEqual(args, ["agent", "prompt", "--inline", "review this"]);
  assert.equal(omarchy.translateLine(""), null);
  assert.equal(omarchy.translateLine("working").type, "message_update");
});

test("registry: unknown names fall back to pi, pi is persistent", () => {
  assert.equal(registry.get("nope").name, "pi");
  assert.equal(registry.get("hermes").name, "hermes");
  assert.equal(pi.persistent, true);
  assert.equal(hermes.persistent, false);
  assert.ok(registry.list().includes("omarchy"));
});

test("hermes instructions land in Omarchy's shared agent file", () => {
  // Point HOME at a scratch dir: this must never touch the real ~/.agents.
  const os = require("os");
  const fs = require("fs");
  const oldHome = process.env.HOME;
  process.env.HOME = fs.mkdtempSync(path.join(os.tmpdir(), "oc-harness-"));
  try {
    const p = hermes.writeInstructions("be terse");
    assert.ok(p, "writeInstructions returned a path");
    assert.ok(p.endsWith(path.join(".agents", "AGENTS.md")));
    assert.match(fs.readFileSync(p, "utf8"), /be terse/);
  } finally {
    process.env.HOME = oldHome;
  }
});

// Codex's argv is the one that changes shape between a fresh turn and a
// resumed one. `codex exec resume` has its own option set: passing -C there
// makes the CLI exit 2 with "unexpected argument '-C'", which reaches the user
// as "Agent process exited with code 2 without producing output".
test("codex argv: fresh turn takes -C and the standard service tier", () => {
  const { cmd, args } = codex.build({ prompt: "hello" });
  assert.equal(cmd, "codex");
  assert.equal(args[0], "exec");
  assert.ok(args.includes("-C"), "a fresh turn pins the working directory");
  const i = args.indexOf("-c");
  assert.ok(i > -1, "the tier is passed explicitly");
  assert.equal(args[i + 1], 'service_tier="standard"');
  assert.equal(args[args.length - 1], "hello");
});

test("codex argv: a resumed turn never passes -C", () => {
  const { args } = codex.build({ prompt: "again", resumeId: "01a1fa06-5310-7de1-bc95-dd19ab8c94a8" });
  assert.deepEqual(args.slice(0, 3), ["exec", "resume", "01a1fa06-5310-7de1-bc95-dd19ab8c94a8"]);
  assert.ok(args.includes("-C") === false, "resume rejects -C and exits 2");
  const i = args.indexOf("-c");
  assert.equal(args[i + 1], 'service_tier="standard"');
  assert.equal(args[args.length - 1], "again");
});

// The config panel writes model and effort into Codex's own config.toml. Two
// things bite here: a key written after a [table] header is silently ignored,
// and an unrecognised key means the picker looks like it saved when it did not.
test("codex config: model and effort land above tables and survive a reread", () => {
  const fs = require("fs");
  const os = require("os");
  const path = require("path");
  const oldHome = process.env.HOME;
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "oc-codex-cfg-"));
  process.env.HOME = home;
  try {
    fs.mkdirSync(path.join(home, ".codex"), { recursive: true });
    fs.writeFileSync(
      path.join(home, ".codex", "config.toml"),
      '[mcp_servers.open-computer]\ncommand = "node"\n',
    );
    const next = codex.setConfigKeys({ model: "gpt-6-luna", model_reasoning_effort: "medium" });
    assert.equal(next.model, "gpt-6-luna");
    assert.equal(next.effort, "medium");

    const text = fs.readFileSync(path.join(home, ".codex", "config.toml"), "utf8");
    const table = text.search(/^\[/m);
    assert.ok(text.indexOf('model = "gpt-6-luna"') < table, "model went above the table");
    assert.ok(text.indexOf('model_reasoning_effort = "medium"') < table, "effort went above the table");

    // A later change replaces in place rather than appending a second key.
    const after = codex.setConfigKeys({ model: "gpt-6.2-sol", model_reasoning_effort: "high" });
    assert.equal(after.model, "gpt-6.2-sol");
    assert.equal(after.effort, "high");
    const reread = fs.readFileSync(path.join(home, ".codex", "config.toml"), "utf8");
    assert.equal(reread.match(/^model = /gm).length, 1);
    assert.equal(reread.match(/^model_reasoning_effort = /gm).length, 1);
  } finally {
    process.env.HOME = oldHome;
  }
});
