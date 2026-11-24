/**
 * The waiting room for prompts that cannot run yet.
 *
 * A one-shot harness (codex) is a single process per turn: there is no stdin to
 * write to, so a prompt typed mid-turn cannot be steered in. It is queued, and the
 * turn that is running drains exactly one item when it exits. Keeping the rules
 * here — rather than inline in two routes — is what makes them testable.
 */

function q(ws) {
  if (!Array.isArray(ws.turnQueue)) ws.turnQueue = [];
  return ws.turnQueue;
}

function enqueue(ws, { prompt, sessionId, queuedAt = Date.now() }) {
  const queue = q(ws);
  queue.push({ prompt, sessionId, queuedAt });
  return queue.length;
}

function list(ws) {
  return q(ws).map((item, index) => ({
    index,
    session_id: item.sessionId,
    queued_at: item.queuedAt || null,
    preview: String(item.prompt || "").slice(0, 120),
  }));
}

function depth(ws) {
  return q(ws).length;
}

function removeAt(ws, index) {
  const queue = q(ws);
  if (!Number.isInteger(index) || index < 0 || index >= queue.length) return false;
  queue.splice(index, 1);
  return true;
}

/** Remove an item and hand it back, for "run this now" rather than "wait". */
function takeAt(ws, index) {
  const queue = q(ws);
  if (!Number.isInteger(index) || index < 0 || index >= queue.length) return null;
  return queue.splice(index, 1)[0];
}

function clear(ws) {
  const queue = q(ws);
  const removed = queue.length;
  queue.length = 0;
  return removed;
}

/**
 * Take the next item for this session, or nothing.
 *
 * Order is global, so an item belonging to another session stays where it is —
 * the queue is not reordered to suit whoever happens to be on screen.
 */
function drainFor(ws, sessionId) {
  const queue = q(ws);
  if (queue.length === 0) return null;
  if (queue[0].sessionId !== sessionId) return null;
  return queue.shift();
}

module.exports = { enqueue, list, depth, removeAt, takeAt, clear, drainFor };
