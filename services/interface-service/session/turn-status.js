/**
 * What the machine is doing, in one place, so the UI does not have to infer it.
 *
 * The header used to flip to "thinking…" between two events, which is a guess: an
 * event can be missed, a turn can start somewhere the page is not listening (a
 * queued prompt, the API), and a page that reloads has no idea a turn is running.
 * The truth is the process: a turn exists exactly while the harness child does.
 *
 * Kept separate from the route so the states can be tested without a server or a
 * live agent.
 */
"use strict";

/**
 * @param {object|null} workspace  the service's shared workspace object
 * @param {number} now             epoch ms, injected so tests need no clock
 * @param {string|null} sessionName  display name for the running session
 */
function currentTurn(workspace, now = Date.now(), sessionName = null) {
  const running = Boolean(workspace && workspace.piProcess && workspace.turnSession);
  if (!running) return { working: false };

  const startedAt = Number(workspace.turnStartedAt) || 0;
  // A turn whose start was never recorded still counts as working; the elapsed
  // time is simply unknown, which is honest, rather than reported as zero.
  const elapsed = startedAt > 0 ? Math.max(0, now - startedAt) : null;

  return {
    working: true,
    session_id: workspace.turnSession,
    session_name: sessionName || null,
    since: startedAt > 0 ? new Date(startedAt).toISOString() : null,
    elapsed_ms: elapsed,
  };
}

module.exports = { currentTurn };
