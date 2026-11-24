const { test } = require("node:test");
const assert = require("node:assert/strict");
const queue = require("../interface-service/session/queue");

// A prompt typed while a one-shot harness is mid-turn has nowhere to go but a
// queue. These are the rules the routes and the hypervisor both depend on.

test("queue: items come out in the order they went in", () => {
  const ws = {};
  queue.enqueue(ws, { prompt: "first", sessionId: "s1" });
  queue.enqueue(ws, { prompt: "second", sessionId: "s1" });
  assert.equal(queue.depth(ws), 2);
  assert.equal(queue.drainFor(ws, "s1").prompt, "first");
  assert.equal(queue.drainFor(ws, "s1").prompt, "second");
  assert.equal(queue.drainFor(ws, "s1"), null);
});

test("queue: another session's turn does not consume this session's prompts", () => {
  const ws = {};
  queue.enqueue(ws, { prompt: "belongs to s2", sessionId: "s2" });
  assert.equal(queue.drainFor(ws, "s1"), null, "order is global, not per-viewer");
  assert.equal(queue.depth(ws), 1, "the item stays put");
  assert.equal(queue.drainFor(ws, "s2").prompt, "belongs to s2");
});

test("queue: an index survives listing, and removing one shifts the rest", () => {
  const ws = {};
  queue.enqueue(ws, { prompt: "a", sessionId: "s1" });
  queue.enqueue(ws, { prompt: "b", sessionId: "s1" });
  queue.enqueue(ws, { prompt: "c", sessionId: "s1" });
  assert.deepEqual(queue.list(ws).map((i) => i.index), [0, 1, 2]);
  assert.equal(queue.removeAt(ws, 1), true);
  assert.deepEqual(queue.list(ws).map((i) => i.preview), ["a", "c"]);
});

test("queue: removing an index that is not there is refused, not ignored", () => {
  const ws = {};
  queue.enqueue(ws, { prompt: "only", sessionId: "s1" });
  assert.equal(queue.removeAt(ws, 5), false);
  assert.equal(queue.removeAt(ws, -1), false);
  assert.equal(queue.removeAt(ws, "0"), false);
  assert.equal(queue.depth(ws), 1);
});

test("queue: a long prompt is listed by its opening, not in full", () => {
  const ws = {};
  queue.enqueue(ws, { prompt: "x".repeat(500), sessionId: "s1" });
  assert.equal(queue.list(ws)[0].preview.length, 120);
});

test("queue: run-now takes the item out, so it cannot run twice", () => {
  const ws = {};
  queue.enqueue(ws, { prompt: "a", sessionId: "s1" });
  queue.enqueue(ws, { prompt: "b", sessionId: "s2" });
  const taken = queue.takeAt(ws, 1);
  assert.equal(taken.prompt, "b");
  assert.equal(taken.sessionId, "s2");
  assert.equal(queue.depth(ws), 1);
  assert.equal(queue.takeAt(ws, 1), null, "the index is gone");
});

test("queue: takeAt refuses nonsense indexes", () => {
  const ws = {};
  queue.enqueue(ws, { prompt: "a", sessionId: "s1" });
  assert.equal(queue.takeAt(ws, 3), null);
  assert.equal(queue.takeAt(ws, -1), null);
  assert.equal(queue.takeAt(ws, "0"), null);
  assert.equal(queue.depth(ws), 1);
});

test("queue: an empty workspace is a queue with nothing in it", () => {
  const ws = {};
  assert.equal(queue.depth(ws), 0);
  assert.deepEqual(queue.list(ws), []);
  assert.equal(queue.drainFor(ws, "s1"), null);
});
