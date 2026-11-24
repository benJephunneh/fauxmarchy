const { test } = require("node:test");
const assert = require("node:assert/strict");
const { currentTurn } = require("../interface-service/session/turn-status");

// The indicator must be a fact about the machine, not about whether the page
// happened to be listening when a turn started.

test("status: no child process means idle, whatever the session records say", () => {
  assert.deepEqual(currentTurn({ piProcess: null, turnSession: "s1" }, 1000), { working: false });
  assert.deepEqual(currentTurn(null, 1000), { working: false });
});

test("status: a live process and a session means working", () => {
  const ws = { piProcess: { pid: 42 }, turnSession: "s1", turnStartedAt: 1000 };
  const s = currentTurn(ws, 46000, "Research");
  assert.equal(s.working, true);
  assert.equal(s.session_id, "s1");
  assert.equal(s.session_name, "Research");
  assert.equal(s.elapsed_ms, 45000);
  assert.equal(s.since, new Date(1000).toISOString());
});

test("status: a process with no recorded start is working with unknown age", () => {
  const s = currentTurn({ piProcess: {}, turnSession: "s1" }, 5000);
  assert.equal(s.working, true);
  assert.equal(s.elapsed_ms, null);
  assert.equal(s.since, null);
});

test("status: a clock that went backwards never reports negative time", () => {
  const s = currentTurn({ piProcess: {}, turnSession: "s1", turnStartedAt: 9000 }, 1000);
  assert.equal(s.elapsed_ms, 0);
});

test("status: an unnamed session still says it is working", () => {
  const s = currentTurn({ piProcess: {}, turnSession: "s9" }, 2000);
  assert.equal(s.working, true);
  assert.equal(s.session_name, null);
});
