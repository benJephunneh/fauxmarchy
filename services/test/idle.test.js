const { test } = require("node:test");
const assert = require("node:assert/strict");
const { checkAgentIdle, canAnswerMidTurn, IDLE_THRESHOLD_MS } = require("../interface-service/idle-detector");

// The chat swallowed two prompts because the idle detector put the prompt bar
// into "respond to the agent" mode while a one-shot harness was running: there is
// no channel to answer into, so the text went nowhere and the user only saw their
// own bubble.

function harness({ interactive, idleMs = 200_000, now = 1_000_000 }) {
  const events = [];
  const ws = {
    piProcess: { pid: 1 },
    pendingHelp: null,
    lastActivityTs: now - idleMs,
    idleSuppressedUntil: 0,
    piRpc: interactive
      ? { write() {}, writable: true }
      : { __harnessChannel: () => {}, write() {} },
  };
  checkAgentIdle({ workspace: ws, broadcast: (e) => events.push(e), now: () => now });
  return { ws, events };
}

test("idle: a one-shot harness is never asked a question it cannot receive", () => {
  const { ws, events } = harness({ interactive: false });
  assert.equal(ws.pendingHelp, null, "no pending help, so the next prompt cannot be captured");
  assert.equal(events.some((e) => e.type === "ask_for_help"), false);
  const note = events.find((e) => e.type === "agent_log");
  assert.match(note.content, /still running/);
});

test("idle: an interactive harness still gets a real question", () => {
  const { ws, events } = harness({ interactive: true });
  assert.equal(ws.pendingHelp.method, "input");
  assert.equal(events.some((e) => e.type === "ask_for_help"), true);
});

test("idle: quiet for two minutes is not stuck", () => {
  const { ws, events } = harness({ interactive: true, idleMs: 120_000 });
  assert.equal(events.length, 0);
  assert.equal(ws.pendingHelp, null);
  assert.ok(IDLE_THRESHOLD_MS >= 180_000, "a build or install is allowed to be quiet for minutes");
});

test("idle: an advisory is not repeated every check", () => {
  const now = 1_000_000;
  const ws = { piProcess: {}, pendingHelp: null, lastActivityTs: now - 400_000, idleSuppressedUntil: 0,
    piRpc: { __harnessChannel: () => {} } };
  const first = [];
  checkAgentIdle({ workspace: ws, broadcast: (e) => first.push(e), now: () => now });
  const second = [];
  checkAgentIdle({ workspace: ws, broadcast: (e) => second.push(e), now: () => now + 5_000 });
  assert.equal(first.length, 1);
  assert.equal(second.length, 0);
});

test("idle: only a real stdin channel counts as answerable", () => {
  assert.equal(canAnswerMidTurn({ piRpc: { __harnessChannel: () => {}, write() {} } }), false);
  assert.equal(canAnswerMidTurn({ piRpc: { write() {}, writable: true } }), true);
  assert.equal(canAnswerMidTurn({ piRpc: null }), false);
});
