const path = require("path");
const { settings, HEADLESS, AGENT_NAME, DELIVERABLES_DIR } = require("../config");
const harnesses = require("../harnesses");
const { workspace, currentAgentStatus } = require("../workspace");
const { broadcast } = require("../broadcast");
const { clearPendingInterrupt } = require("../interrupt");
const { runPromptPreflight } = require("../preflight");
const { cleanupDesktop, sendRpcPrompt, sendAgentPrompt } = require("../pi/process");
const { launchPiAgent, getTaskUsage } = require("../session/hypervisor");
const { currentTurn } = require("../session/turn-status");
const { canAnswerMidTurn } = require("../idle-detector");
const turnQueue = require("../session/queue");
const chatLog = require("../session/chat-log");
const { getProxyUsage, resetProxyUsage } = require("../llm-proxy");
const {
  normalizePlanItems,
  promptWithApprovedPlan,
  clearPendingPlan,
  launchPlanningPi,
} = require("../session/planning");
const { launchDelegationPi } = require("../session/delegation");
const { clearSubagentRun, abortSubagentRun } = require("../session/subagent-run");
const { resolveBaseUrlForGuest } = require("../utils/env");
const {
  startSession,
  ensureActive,
  activateSession,
  currentSession,
  getSession,
  endSession,
  renameSession,
  deleteSession,
  setStatus,
  listSessions,
  getSessionMessages,
} = require("../session/chat-log");

function registerApiRoutes(app) {
  // ── Health check ───────────────────────────────────────────────────────

  app.get("/api/v1/ping", (_req, res) => {
    res.json({
      service: "interface-service",
      agent: AGENT_NAME,
      status: "ok",
      uptime_seconds: Math.floor(process.uptime()),
      node_version: process.version,
      platform: process.platform,
      arch: process.arch,
      memory_mb: Math.floor(process.memoryUsage.rss() / 1024 / 1024),
      port: process.env.PORT || 8080,
    });
  });

  // ── Agent status ───────────────────────────────────────────────────────

  // `working` is separate from `agent_status` on purpose: the latter is "has a
  // child ever been launched and did it exit", which stays true after a turn ends
  // and is false during a detached turn in another session. The indicator needs
  // "is a harness child running right now", read from the process itself so a
  // reloaded page, a queued prompt and a turn started through the API agree.
  app.get("/api/v1/status", (_req, res) => {
    const turn = currentTurn(workspace, Date.now(), getSession(workspace.turnSession)?.name || null);
    res.json({
      workspace_id: workspace.id,
      name: workspace.name,
      status: "running",
      agent_status: currentAgentStatus(),
      working: turn.working,
      turn_session: turn.session_id || null,
      turn_session_name: turn.session_name || null,
      turn_since: turn.since || null,
      turn_elapsed_ms: turn.elapsed_ms ?? null,
      turn_queue: turnQueue.depth(workspace),
      last_exit_code: workspace.lastExitCode,
      subagent_run: workspace.subagentRun
        ? {
            id: workspace.subagentRun.id,
            status: workspace.subagentRun.status,
            active_index: workspace.subagentRun.activeIndex,
            total: workspace.subagentRun.units.length,
          }
        : null,
    });
  });

  // ── Context compaction ─────────────────────────────────────────────────

  app.post("/api/v1/compact", (_req, res) => {
    const rpc = workspace.subagentRun?.activeRpc || workspace.piRpc;
    if (!rpc) return res.json({ status: "no_agent_running" });
    rpc.write(JSON.stringify({ type: "compact" }) + "\n");
    console.log("[pi] Manual compaction triggered");
    broadcast({ type: "agent_log", content: "[compact] Manual compaction triggered" });
    res.json({ status: "ok" });
  });

  // ── Abort ──────────────────────────────────────────────────────────────

  // What is waiting, and why. A queued prompt used to be invisible: the bubble
  // appeared and nothing said the turn had not started yet.
  app.get("/api/v1/queue", (req, res) => {
    // The owning session's name matters: an item waits for its own session, so a
    // prompt queued in one tab looks stuck when you are reading another one.
    const items = turnQueue.list(workspace).map((item) => {
      const session = item.session_id ? chatLog.getSession(item.session_id) : null;
      return { ...item, session_name: session ? session.name || null : null };
    });
    res.json({ items, depth: turnQueue.depth(workspace), active_session: chatLog.ensureActive() });
  });

  // "Run this now" — for a prompt that is waiting because of which session you are
  // looking at rather than because a turn is busy. Refuses while a child is alive:
  // two turns on one desktop is the thing the queue exists to prevent.
  app.post("/api/v1/queue/:index/run", (req, res) => {
    if (workspace.piProcess || workspace.planningProcess) {
      return res.status(409).json({
        error: "a turn is still running — wait for it, or send with Ctrl+Enter to interrupt",
      });
    }
    const item = turnQueue.takeAt(workspace, Number(req.params.index));
    if (!item) return res.status(404).json({ error: "no queued prompt at that index" });
    if (item.sessionId && chatLog.getSession(item.sessionId)) {
      chatLog.activateSession(item.sessionId);
    }
    console.log(`[queue] running a waiting prompt now (session ${item.sessionId})`);
    broadcast({
      type: "session_queued",
      session_id: item.sessionId,
      ahead: turnQueue.depth(workspace),
      started: true,
    });
    launchPiAgent(item.prompt);
    res.json({ status: "running", session_id: item.sessionId, depth: turnQueue.depth(workspace) });
  });

  app.delete("/api/v1/queue/:index", (req, res) => {
    const index = Number(req.params.index);
    if (!turnQueue.removeAt(workspace, index)) {
      return res.status(404).json({ error: "no queued prompt at that index" });
    }
    broadcast({ type: "session_queued", ahead: turnQueue.depth(workspace), content: "Removed from the queue" });
    res.json({ status: "removed", depth: turnQueue.depth(workspace) });
  });

  app.post("/api/v1/abort", (req, res) => {
    // Three choices, three meanings: kill the turn, let it keep running while the
    // user moves on, or do nothing. `detach` leaves the process alive and marks
    // its session background; the desktop stays with it, and new prompts queue.
    const mode = (req.body && req.body.mode) || "kill";
    if (mode === "detach") {
      if (!workspace.piProcess) return res.json({ status: "no_agent_running" });
      const id = workspace.turnSession;
      if (id) setStatus(id, "background");
      workspace.pendingHelp = null;
      clearPendingPlan();
      clearPendingInterrupt();
      broadcast({
        type: "agent_detached",
        session_id: id,
        content: "[session] Turn continues in the background",
      });
      return res.json({ status: "detached", session_id: id });
    }
    if (mode !== "kill") {
      return res.status(400).json({ error: "mode must be kill or detach" });
    }
    if (
      !workspace.piProcess &&
      !workspace.planningProcess &&
      !workspace.pendingPlan &&
      !workspace.subagentRun
    ) {
      return res.json({ status: "no_agent_running" });
    }
    abortSubagentRun("Subagent run aborted by operator");
    if (workspace.piProcess) {
      console.log(`[pi] Aborting agent (pid ${workspace.piProcess.pid})`);
      workspace.piProcess.kill("SIGKILL");
    }
    workspace.piProcess = null;
    workspace.piRpc = null;
    workspace.pendingHelp = null;
    clearPendingPlan();
    clearPendingInterrupt();
    if (workspace.turnSession) setStatus(workspace.turnSession, "idle");
    workspace.turnSession = null;
    workspace.turnStartedAt = null;
    broadcast({ type: "agent_log", content: "[ABORTED] Agent killed by operator" });
    broadcast({ type: "agent_done", code: -1 });
    cleanupDesktop();
    res.json({ status: "aborted" });
  });

  app.post("/api/v1/subagents/:runId/abort", (req, res) => {
    const { runId } = req.params;
    if (!workspace.subagentRun || workspace.subagentRun.id !== runId) {
      return res.status(404).json({ error: "subagent run not found" });
    }
    abortSubagentRun("Subagent run aborted by operator");
    cleanupDesktop();
    res.json({ status: "aborted", runId });
  });

  // ── Runtime config ─────────────────────────────────────────────────────

  app.post("/api/v1/config", (req, res) => {
    const { api_key, model, base_url, parallel_tool_calls } = req.body;
    if (api_key !== undefined) settings.OPENAI_API_KEY = api_key;
    if (model !== undefined) settings.OPENAI_MODEL = model;
    if (base_url !== undefined) settings.OPENAI_BASE_URL = base_url;
    if (parallel_tool_calls !== undefined)
      settings.PARALLEL_TOOL_CALLS = !!parallel_tool_calls;

    const masked = settings.OPENAI_API_KEY
      ? `${settings.OPENAI_API_KEY.slice(0, 7)}...${settings.OPENAI_API_KEY.slice(-4)}`
      : "(not set)";
    console.log(
      `[config] Updated — key=${masked}, model=${settings.OPENAI_MODEL}, base_url=${settings.OPENAI_BASE_URL || "(default)"}`,
    );
    res.json({
      status: "ok",
      model: settings.OPENAI_MODEL,
      api_key_set: !!settings.OPENAI_API_KEY,
      base_url: settings.OPENAI_BASE_URL,
      parallel_tool_calls: settings.PARALLEL_TOOL_CALLS,
    });
  });

  app.get("/api/v1/config", (_req, res) => {
    res.json({
      model: settings.OPENAI_MODEL,
      api_key_set: !!settings.OPENAI_API_KEY,
      base_url: settings.OPENAI_BASE_URL,
      context_window: settings.CONTEXT_WINDOW,
      parallel_tool_calls: settings.PARALLEL_TOOL_CALLS,
    });
  });

  // ── Models discovery ───────────────────────────────────────────────────

  app.get("/api/v1/models", async (req, res) => {
    const baseUrl =
      req.query.base_url || settings.OPENAI_BASE_URL || "https://api.openai.com/v1";
    const apiKey = req.query.api_key || settings.OPENAI_API_KEY;
    if (!apiKey && baseUrl === "https://api.openai.com/v1")
      return res.json({ models: [] });

    const modelsUrl =
      resolveBaseUrlForGuest(baseUrl).replace(/\/+$/, "") + "/models";
    console.log(`[models] Fetching ${modelsUrl} (from base_url=${baseUrl})`);
    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 5000);
      const headers = {};
      if (apiKey) headers["Authorization"] = `Bearer ${apiKey}`;
      const resp = await fetch(modelsUrl, { headers, signal: controller.signal });
      clearTimeout(timeout);
      if (!resp.ok) {
        console.warn(`[models] ${modelsUrl} returned ${resp.status}`);
        return res.json({ models: [] });
      }
      const body = await resp.json();
      const models = (body.data || []).map((m) => m.id).sort();
      console.log(
        `[models] Found ${models.length} models: ${models.slice(0, 5).join(", ")}${models.length > 5 ? "..." : ""}`,
      );
      res.json({ models });
    } catch (err) {
      console.error(`[models] Failed to fetch ${modelsUrl}: ${err.message}`);
      res.json({ models: [] });
    }
  });

  // ── Token usage ────────────────────────────────────────────────────────
  // Proxy-reported tokens (from actual OpenAI usage fields) take precedence
  // over the hypervisor's char-based estimates.  The proxy accumulates
  // session-wide; task usage tracks per-agent-invocation tool activity.

  app.get("/api/v1/usage", (_req, res) => {
    const u = { ...getTaskUsage() };
    const proxy = getProxyUsage();
    u.elapsedMs = u.startedAt ? Date.now() - u.startedAt : 0;
    u.toolResultTokensEstimated = Math.ceil(u.toolResultCharsTotal / 4);
    u.toolArgTokensEstimated = Math.ceil(u.toolArgCharsTotal / 4);
    if (proxy.inputTokens > 0 || proxy.outputTokens > 0) {
      u.inputTokensReported  = proxy.inputTokens;
      u.outputTokensReported = proxy.outputTokens;
    }
    u.proxyCalls        = proxy.calls;
    u.lastInputTokens   = proxy.lastInputTokens || 0;
    u.contextWindow     = settings.CONTEXT_WINDOW || 0;
    res.json(u);
  });

  // ── Session history ────────────────────────────────────────────────────

  app.get("/api/v1/sessions", (_req, res) => {
    const limit = parseInt(_req.query.limit) || 50;
    res.json({ sessions: listSessions(limit) });
  });

  app.get("/api/v1/sessions/current", (_req, res) => {
    res.json({ session: currentSession() });
  });

  app.get("/api/v1/sessions/:id/messages", (req, res) => {
    const messages = getSessionMessages(req.params.id);
    if (!messages.length) {
      const active = currentSession();
      if (active && active.id !== req.params.id) {
        return res.status(404).json({ error: "session not found" });
      }
    }
    res.json({ session_id: req.params.id, messages });
  });

  // ── Session CRUD ───────────────────────────────────────────────────────
  // A session is a named conversation you can come back to, with its own harness
  // thread. Creating one does not auto-adopt anything at boot: the list is how
  // you return to an old conversation.

  app.post("/api/v1/sessions", (req, res) => {
    const name = req.body && req.body.name ? String(req.body.name) : null;
    const id = startSession({ name });
    res.json({ status: "ok", session: getSession(id) });
  });

  app.post("/api/v1/sessions/:id/activate", (req, res) => {
    const id = req.params.id;
    const record = getSession(id);
    if (!record) return res.status(404).json({ error: "session not found" });

    // Switching while a turn runs is the user's call, but not a silent kill:
    // the client asked for the dialog and sends `stop` or `detach` first. Here we
    // only refuse, and say which session is holding the machine.
    const runningElsewhere =
      workspace.piProcess && workspace.turnSession && workspace.turnSession !== id;
    if (runningElsewhere) {
      if (!(req.body && req.body.force)) {
        return res.status(409).json({
          error: "a turn is running in another session",
          busy: {
            session_id: workspace.turnSession,
            name: getSession(workspace.turnSession)?.name || null,
          },
          options: ["stop", "detach", "cancel"],
        });
      }
      // `force` means stop: the client showed the dialog and chose to end the
      // turn. Detaching goes through /api/v1/abort with mode=detach instead.
      console.log(`[session] Switching sessions — killing the running turn`);
      workspace.piProcess.kill("SIGKILL");
      setStatus(workspace.turnSession, "idle");
      workspace.turnStartedAt = null;
      workspace.piProcess = null;
      workspace.piRpc = null;
      workspace.turnSession = null;
      workspace.pendingHelp = null;
      clearPendingPlan();
    }

    activateSession(id);
    res.json({ status: "ok", session: getSession(id) });
  });

  app.patch("/api/v1/sessions/:id", (req, res) => {
    const name = req.body && req.body.name;
    const record = renameSession(req.params.id, name);
    if (!record) return res.status(404).json({ error: "session not found" });
    res.json({ status: "ok", session: record });
  });

  app.delete("/api/v1/sessions/:id", (req, res) => {
    const id = req.params.id;
    if (workspace.piProcess && workspace.turnSession === id) {
      return res.status(409).json({ error: "that session has a running turn; stop it first" });
    }
    if (!deleteSession(id)) return res.status(404).json({ error: "session not found" });
    // Record, transcript and harness thread are gone from disk. Anything the
    // agent built — files, deliverables, the guest — is untouched.
    res.json({ status: "deleted", session_id: id });
  });

  // ── Send prompt ────────────────────────────────────────────────────────
  // Routes incoming prompts to the right handler depending on session state:
  //   1. Pending help → send as help response to the requesting agent
  //   2. Active hypervisor → send as follow-up RPC prompt
  //   3. No agent running → run preflight classifier, then dispatch

  app.post("/api/v1/prompt", async (req, res) => {
    const { prompt } = req.body;
    // Every prompt logs its arrival and its outcome: a message that produces no
    // line at all did not reach the service, which is a different bug from one
    // that arrived and went nowhere.
    console.log(`[prompt] received ${String(prompt || "").length} chars (session ${workspace.turnSession || "idle"})`);
    if (!prompt) return res.status(400).json({ error: "prompt is required" });
    // A harness that carries its own credentials (Codex, bound to a ChatGPT login)
    // has no use for an API key, and demanding one made a logged-in chat box refuse
    // every prompt with "OPENAI_API_KEY not configured".
    const harness = harnesses.get(harnesses.selected());
    const needsApiKey = harness.requiresApiKey !== false;
    if (needsApiKey && !settings.OPENAI_API_KEY && !settings.OPENAI_BASE_URL) {
      return res.status(500).json({
        error:
          "OPENAI_API_KEY not configured — POST /api/v1/config with api_key " +
          "(or set base_url for local providers)",
      });
    }

    // If an agent has asked for help, this prompt is the user's response.
    if (workspace.pendingHelp) {
      // Only a real stdin channel can carry an answer into a running turn. The
      // synthetic one-shot channel has a no-op write(), so answering through it
      // acknowledged the text and delivered nothing.
      const channel = workspace.pendingHelp.rpc || workspace.piRpc;
      const responseRpc = channel && typeof channel.write === "function" && !channel.__harnessChannel
        ? channel
        : null;
      if (responseRpc) {
        responseRpc.write(
          JSON.stringify({
            type: "extension_ui_response",
            id: workspace.pendingHelp.id,
            value: prompt,
          }) + "\n",
        );
        broadcast({ type: "agent_log", content: `[help] Response sent: ${prompt}` });
        broadcast({ type: "chat_message", content: prompt, role: "user" });
        workspace.pendingHelp = null;
        return res.json({ status: "prompt_sent", workspace_id: workspace.id });
      }
      workspace.pendingHelp = null;
    }

    // A new prompt while a subagent is active — tear it down first.
    if (workspace.subagentRun) {
      clearSubagentRun();
      broadcast({ type: "agent_log", content: "[subagents] Cleared subagent run for new prompt" });
    }

    // A turn belongs to one session. If another session's turn is still running
    // — detached — this prompt waits for it rather than being injected into it:
    // two turns would share one desktop and one history.
    const activeId = ensureActive();

    // "This now" — Ctrl+Enter. A harness with a real channel is steered in place;
    // a one-shot harness has to be stopped, because a second child on the same
    // thread is two writers on one history. The message is carried across the
    // restart by interruptLaunch, so your new instruction leads the next turn.
    if (req.body.mode === "interrupt" && workspace.piProcess) {
      if (canAnswerMidTurn(workspace)) {
        console.log("[prompt] steer (in place)");
        sendRpcPrompt(prompt);
        broadcast({ type: "chat_message", role: "user", content: prompt, session_id: activeId });
        return res.json({ status: "steered", session_id: activeId });
      }
      console.log(`[prompt] interrupt: stopping pid ${workspace.piProcess.pid}, restarting with this message`);
      workspace.interruptLaunch = prompt;
      broadcast({ type: "agent_log", content: "[interrupt] Stopping the current turn — your message leads the next" });
      workspace.piProcess.kill("SIGKILL");
      return res.json({ status: "interrupted", session_id: activeId });
    }

    if (workspace.piProcess && workspace.turnSession && workspace.turnSession !== activeId) {
      const depth = turnQueue.enqueue(workspace, { prompt, sessionId: activeId });
      broadcast({ type: "chat_message", role: "user", content: prompt, session_id: activeId });
      broadcast({ type: "chat_message", role: "user", content: prompt, session_id: activeId });
      broadcast({
        type: "session_queued",
        session_id: activeId,
        ahead: depth,
        content: `Queued behind the turn still running in ${workspace.turnSession}`,
      });
      console.log(`[prompt] queued behind a detached turn (${depth} waiting)`);
      return res.status(202).json({ status: "queued", session_id: activeId, ahead: depth });
    }

    // A one-shot harness (codex) cannot receive a message mid-turn: its channel
    // starts a *new* turn, which would put two children on the same thread and one
    // history. Queue it and let the running turn drain it on exit — the prompt then
    // runs by itself instead of looking like a lost message until you retype it.
    if (workspace.piProcess && workspace.turnSession === activeId && !canAnswerMidTurn()) {
      const depth = turnQueue.enqueue(workspace, { prompt, sessionId: activeId });
      broadcast({ type: "chat_message", role: "user", content: prompt, session_id: activeId });
      broadcast({
        type: "session_queued",
        session_id: activeId,
        ahead: depth,
        content: `Queued — the agent is still working; this starts when the turn ends`,
      });
      console.log(`[prompt] queued behind the running turn (${depth} waiting)`);
      return res.status(202).json({ status: "queued", session_id: activeId, ahead: depth });
    }

    // Hypervisor is running — forward as a follow-up prompt.
    if (workspace.piRpc) {
      sendRpcPrompt(prompt);
      broadcast({ type: "agent_log", content: `Prompt sent: ${prompt}` });
      broadcast({ type: "chat_message", content: prompt, role: "user" });
      return res.json({ status: "prompt_sent", workspace_id: workspace.id });
    }

    if (workspace.pendingPlan || workspace.planningProcess) {
      clearPendingPlan();
    }

    // After a subagent run, continue in hypervisor mode without re-running preflight.
    if (workspace.subagentContext) {
      broadcast({ type: "agent_log", content: `Prompt sent: ${prompt}` });
      broadcast({ type: "chat_message", content: prompt, role: "user" });
      launchPiAgent(prompt);
      return res.json({ status: "prompt_sent", workspace_id: workspace.id });
    }

    const preflight = await runPromptPreflight(prompt);
    const preflightLine = `[preflight] ${preflight.mode}: ${preflight.reason}`;
    console.log(preflightLine);
    broadcast({ type: "agent_log", content: preflightLine });
    broadcast({ type: "agent_log", content: `Prompt sent: ${prompt}` });
    broadcast({ type: "chat_message", content: prompt, role: "user" });

    if (preflight.mode === "delegate_sequential") {
      const requestId = launchDelegationPi(prompt, {
        preflight,
        reason: preflight.reason,
      });
      return res.json({ status: "subagents_pending", workspace_id: workspace.id, requestId });
    }

    if (preflight.mode === "plan_first") {
      const requestId = launchPlanningPi(prompt, { preflight });
      return res.json({ status: "plan_pending", workspace_id: workspace.id, requestId });
    }

    console.log(`[prompt] launching a turn`);
    launchPiAgent(prompt);
    res.json({ status: "prompt_sent", workspace_id: workspace.id });
  });

  // ── Plan review response ───────────────────────────────────────────────

  app.post("/api/v1/plan-response", (req, res) => {
    const { requestId, action, items, feedback, answers } = req.body || {};
    if (!requestId) return res.status(400).json({ error: "requestId is required" });
    if (!workspace.pendingPlan || workspace.pendingPlan.id !== requestId) {
      return res.status(404).json({ error: "no pending plan with that id" });
    }

    const editedItems = normalizePlanItems(items);
    const plan = workspace.pendingPlan;

    if (action === "approve") {
      clearPendingPlan();
      const approvedPrompt = promptWithApprovedPlan(
        plan.prompt,
        editedItems.length > 0 ? editedItems : plan.items,
        answers,
      );
      broadcast({
        type: "agent_log",
        content: `[planning] Approved ${editedItems.length || plan.items.length} plan item(s)`,
      });
      broadcast({ type: "plan_resolved", requestId, status: "Approved" });
      launchDelegationPi(approvedPrompt, {
        id: `subagents-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        planItems: editedItems.length > 0 ? editedItems : plan.items,
        reason: "approved plan execution",
      });
      return res.json({ status: "approved", workspace_id: workspace.id });
    }

    if (action === "deny") {
      const attempt = (plan.attempt || 1) + 1;
      workspace.pendingPlan = null;
      const newRequestId = launchPlanningPi(plan.prompt, {
        id: `plan-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        attempt,
        previousItems: editedItems.length > 0 ? editedItems : plan.items,
        feedback,
        answers,
        preflight: {
          mode: "plan_first",
          reason: `previous plan denied${feedback ? `: ${feedback}` : ""}`,
          plan_hint: editedItems.length > 0 ? editedItems : plan.items,
        },
      });
      broadcast({
        type: "agent_log",
        content: `[planning] Plan denied; generating revision ${attempt}`,
      });
      broadcast({ type: "plan_resolved", requestId, status: "Denied; waiting for revision" });
      return res.json({ status: "regenerating", workspace_id: workspace.id, requestId: newRequestId });
    }

    return res.status(400).json({ error: "action must be approve or deny" });
  });

  // ── New session ────────────────────────────────────────────────────────

  app.post("/api/v1/new-session", (req, res) => {
    const name = req.body && req.body.name ? String(req.body.name) : null;
    const sessionId = startSession({ name });
    clearSubagentRun();
    resetProxyUsage();
    broadcast({ type: "proxy_usage", inputTokens: 0, outputTokens: 0, calls: 0, reset: true });
    workspace.subagentContext = null;
    if (workspace.piProcess) {
      console.log(`[pi] User requested new session — killing agent`);
      workspace.piProcess.kill("SIGTERM");
      workspace.piProcess = null;
      workspace.piRpc = null;
      workspace.pendingHelp = null;
      clearPendingPlan();
      clearPendingInterrupt();
      workspace.lastActivityTs = 0;
      workspace.idleSuppressedUntil = 0;
      cleanupDesktop();
    }
    clearPendingPlan();
    workspace.logBuffer = [];
    broadcast({ type: "session_changed", session_id: sessionId, name });
    res.json({ status: "ok", session_id: sessionId });
  });

  // ── Help response ──────────────────────────────────────────────────────
  // The UI can also respond to ask_for_help via this endpoint (alternative
  // to the next /api/v1/prompt call).

  app.post("/api/v1/help-response", (req, res) => {
    const { requestId, response } = req.body;
    if (!requestId) return res.status(400).json({ error: "requestId is required" });

    if (workspace.pendingHelp?.id === requestId) {
      // Idle/loop-triggered prompts are sent as RPC follow-ups.
      if (requestId.startsWith("idle-") || requestId.startsWith("loop-")) {
        const isLoop = requestId.startsWith("loop-");
        workspace.pendingHelp = null;
        workspace.lastActivityTs = Date.now();
        if (isLoop) {
          const loopDetect = require("../loop-detect");
          loopDetect.resetLoopDetector();
        }
        // A nudge is a prompt, not a message into the running turn: one-shot
        // harnesses (codex) cannot be written to mid-turn. Try the follow-up path
        // first, and if there is no launch to resume — after a service restart,
        // say — start a real turn instead of dropping the text on the floor.
        if (response) {
          const sid = workspace.currentSessionId || workspace.turnSession;
          const followedUp = sid ? sendAgentPrompt(response, sid) : false;
          if (!followedUp) {
            console.log(`[idle] no resumable launch for ${sid || "this session"}; starting a turn`);
            launchPiAgent(response);
          }
          broadcast({
            type: "agent_log",
            content: `[${isLoop ? "loop nudge" : "idle nudge"}] Sent: ${response}`,
          });
        } else {
          workspace.idleSuppressedUntil = Date.now() + 5 * 60 * 1000;
        }
        console.log(`[pi] ${isLoop ? "Loop" : "Idle"} response: ${response || "(dismissed)"}`);
        return res.json({ status: "ok" });
      }

      // Only a real stdin channel can carry an answer into a running turn. The
      // synthetic one-shot channel has a no-op write(), so answering through it
      // acknowledged the text and delivered nothing.
      const channel = workspace.pendingHelp.rpc || workspace.piRpc;
      const responseRpc = channel && typeof channel.write === "function" && !channel.__harnessChannel
        ? channel
        : null;
      if (responseRpc) {
        responseRpc.write(
          JSON.stringify({
            type: "extension_ui_response",
            id: requestId,
            value: response || "",
          }) + "\n",
        );
        workspace.pendingHelp = null;
        console.log(`[pi] Help response sent: ${response}`);
        return res.json({ status: "ok" });
      }
      if (response) {
        // Nothing to answer into: run the text as an ordinary prompt instead of
        // failing the request. This is what the user's keystrokes meant.
        workspace.pendingHelp = null;
        broadcast({ type: "chat_message", content: response, role: "user" });
        launchPiAgent(response);
        return res.json({ status: "prompt_sent", workspace_id: workspace.id });
      }
      return res.status(500).json({ error: "agent not running" });
    }

    // A stale banner on the client is the common cause; say so, because the user
    // otherwise sees their text vanish.
    console.log(`[help] no pending request for ${requestId} — client has a stale banner`);
    return res.status(404).json({ error: "no pending help request with that id" });
  });

  // ── Headless root ──────────────────────────────────────────────────────

  app.get("/", (req, res, next) => {
    if (!HEADLESS) return next();
    res.json({
      service: "interface-service",
      agent: AGENT_NAME,
      status: "ok",
      agent_status: currentAgentStatus(),
      headless: true,
      uptime_seconds: Math.floor(process.uptime()),
      platform: process.platform,
      arch: process.arch,
      memory_mb: Math.floor(process.memoryUsage.rss() / 1024 / 1024),
      port: process.env.PORT || 8080,
      endpoints: {
        api: "/api/v1/",
        events: "/ws/events",
        upload: "/ws/upload",
        desktop: "/desktop/",
      },
    });
  });
}

module.exports = { registerApiRoutes };
