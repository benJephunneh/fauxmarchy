const { workspace } = require("../workspace");
const { broadcast } = require("../broadcast");

// A turn that installs something, builds, or reads a large tree can be quiet for
// minutes. Sixty seconds produced false "stuck" prompts in the middle of healthy
// work, so this is deliberately generous.
const IDLE_THRESHOLD_MS = 180_000;
const IDLE_CHECK_INTERVAL_MS = 5_000;
const QUIET_ADVISORY_MS = 180_000;

/**
 * Whether the harness can be answered mid-turn.
 *
 * pi keeps a stdin RPC channel. Codex and the other one-shot harnesses do not:
 * their synthetic channel starts a *new* turn, so offering "respond to the agent"
 * while one is running is a promise the machine cannot keep — and the answer used
 * to be swallowed by a channel whose write() is a no-op.
 */
function canAnswerMidTurn(ws = workspace) {
  const channel = ws.piRpc;
  return Boolean(channel && typeof channel.write === "function" && !channel.__harnessChannel);
}

/**
 * @param {object} deps  injectable for tests: { workspace, broadcast, now }
 */
function checkAgentIdle(deps = {}) {
  const ws = deps.workspace || workspace;
  const emit = deps.broadcast || broadcast;
  const now = deps.now ? deps.now() : Date.now();

  if (!ws.piProcess) return;
  if (ws.pendingHelp) return;
  if (ws.lastActivityTs === 0) return;
  if (now < ws.idleSuppressedUntil) return;

  const idleMs = now - ws.lastActivityTs;
  if (idleMs < IDLE_THRESHOLD_MS) return;

  const idleSec = Math.round(idleMs / 1000);

  if (!canAnswerMidTurn(ws)) {
    // Advisory only: the agent is still working and there is nowhere to type an
    // answer. Say so in the log, and do not touch the prompt bar.
    emit({
      type: "agent_log",
      content: `[idle] No output for ${idleSec}s, but the agent is still running — nothing to answer.`,
    });
    ws.idleSuppressedUntil = now + QUIET_ADVISORY_MS;
    console.log(`[idle] quiet for ${idleSec}s; still running, advisory only`);
    return;
  }

  const fakeId = `idle-${now}`;
  ws.pendingHelp = { id: fakeId, method: "input" };

  emit({
    type: "ask_for_help",
    requestId: fakeId,
    method: "input",
    content: `The agent has been idle for ${idleSec}s — it may be stuck. Does it need help?`,
    title: "Agent Idle",
  });

  console.log(`[idle] Agent idle for ${idleSec}s — surfaced prompt to user`);
}

function startIdleDetector() {
  setInterval(() => checkAgentIdle(), IDLE_CHECK_INTERVAL_MS);
}

module.exports = { checkAgentIdle, startIdleDetector, canAnswerMidTurn, IDLE_THRESHOLD_MS };
