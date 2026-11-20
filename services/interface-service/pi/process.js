const { spawn, execFile } = require("child_process");
const path = require("path");
const fs = require("fs");
const {
  settings,
  EXTENSIONS_DIR,
  LOGS_DIR,
  AGENT_NAME,
  PORT,
} = require("../config");
const { workspace } = require("../workspace");
const { resolveBaseUrlForGuest } = require("../utils/env");

// ─── System prompt ─────────────────────────────────────────────────────────
// Injected into every pi agent session.  Subagents get an abbreviated version
// built in session/subagent-run.js via buildSubagentPrompt().

const SYSTEM_PROMPT = `You are an autonomous AI agent running on an Omarchy Linux desktop (Hyprland on Wayland). The user talks to you in one continuing conversation, so earlier turns are in your context: treat a follow-up as continuing work unless the user clearly starts something new. Work until the task is complete.

The user watches the desktop through a live stream. Use the provided tools to open browsers, inspect pages, control native apps, ask the user, and save deliverables. The tool descriptions are the source of truth for exact arguments and capabilities.

Operational rules:
- Prefer lightweight state/text tools before visual tools: page_state/page_read for browser pages, app_read_state for native apps.
- Do not take screenshots unless the user explicitly asks for a screenshot or image-based verification.
- Use open_browser for web pages and app_open/app_* tools for native desktop apps; do not launch GUI apps from bash.
- Use bash for CLI work, scripts, package installs, and file operations. GUI commands run on Wayland and need no DISPLAY; launch them with their own command and they appear on the desktop.
- Use ask_user for any clarification or decision that needs the user.
- File locations: use /tmp or ~/workspace for all intermediate and working files (scripts, data downloads, scratch files, intermediate outputs). Only call save_deliverable for the final output the user explicitly asked for — do not save intermediate or working files as deliverables.
- User-uploaded files are in ~/uploads.
- Never fabricate facts, titles, summaries, citations, or data. Fetch/read real content before reporting on it.`;

// ─── Desktop cleanup ───────────────────────────────────────────────────────
// Kill GUI apps between tasks so the desktop resets cleanly.

let _cleanupInFlight = false;

function cleanupDesktop() {
  if (_cleanupInFlight) return;
  _cleanupInFlight = true;

  const browsers = ["chromium", "chromium-browser", "google-chrome", "firefox"];
  const otherApps = [
    "thunar",
    "mousepad",
    "xfce4-terminal",
    "libreoffice",
    "eog",
    "evince",
    "gedit",
    "nemo",
  ];

  const browserPattern = browsers.join("|");
  execFile(
    "pkill",
    ["--oldest", "-f", "--signal", "TERM", browserPattern],
    (err) => {
      if (!err)
        console.log(
          `[cleanup] Sent SIGTERM to browser (oldest, pattern: ${browserPattern})`,
        );
      else if (err.code !== 1)
        console.error(`[cleanup] browser SIGTERM error: ${err.message}`);
    },
  );

  execFile("pkill", ["-f", otherApps.join("|")], (err) => {
    if (!err) console.log(`[cleanup] Killed other apps`);
    else if (err.code !== 1)
      console.error(`[cleanup] pkill error: ${err.message}`);
  });

  // Force-kill browsers if still alive after 2 s
  setTimeout(() => {
    execFile("pkill", ["-KILL", "-f", browserPattern], (err) => {
      if (!err) console.log(`[cleanup] Force-killed remaining browsers`);
      else if (err.code !== 1)
        console.error(`[cleanup] browser SIGKILL error: ${err.message}`);
    });
    console.log("[cleanup] Desktop apps cleaned up");
    _cleanupInFlight = false;
  }, 2000);
}

// ─── Trace logging ─────────────────────────────────────────────────────────
// Writes a JSON-lines trace entry scoped to a session.
// Each session gets its own file: /home/agent/logs/<sessionId>.jsonl
// A cron job removes files older than 3 hours so the directory never bloats.

/** Rotate at 16 MB, keeping one previous file. A three-step run writes ~18 MB. */
const TRACE_MAX_BYTES = 16 * 1024 * 1024;
let traceWrites = 0;

function rotateTraceIfNeeded(logFile, force = false) {
  // Checking every 200 entries keeps the stat() cost off the hot path.
  if (!force && ++traceWrites % 200 !== 0) return;
  try {
    if (fs.statSync(logFile).size < TRACE_MAX_BYTES) return;
    try { fs.unlinkSync(`${logFile}.2`); } catch {}
    try { fs.renameSync(`${logFile}.1`, `${logFile}.2`); } catch {}
    fs.renameSync(logFile, `${logFile}.1`);
  } catch {}
}

function writeTrace(entry, sessionId) {
  const sid = sessionId || workspace.currentSessionId || AGENT_NAME;
  const logFile = path.join(LOGS_DIR, `${sid}.jsonl`);
  try {
    fs.mkdirSync(LOGS_DIR, { recursive: true });
    rotateTraceIfNeeded(logFile);
    fs.appendFileSync(logFile, JSON.stringify(entry) + "\n");
  } catch {}
}

// ─── RPC communication ─────────────────────────────────────────────────────
// Writes a follow-up prompt to the active hypervisor pi process via stdin RPC.

function sendRpcPrompt(prompt) {
  if (!workspace.piRpc) return;
  // A one-shot harness has no stdin RPC; its synthetic channel starts a turn.
  if (typeof workspace.piRpc.__harnessChannel === "function") {
    workspace.piRpc.__harnessChannel(prompt);
    console.log(`[harness] follow-up turn started: ${prompt}`);
    return;
  }
  workspace.piRpc.write(
    JSON.stringify({
      id: `prompt-${Date.now()}`,
      type: "prompt",
      message: prompt,
      streamingBehavior: "followUp",
    }) + "\n",
  );
  console.log(`[pi] RPC prompt sent: ${prompt}`);
}

// ─── Models configuration ──────────────────────────────────────────────────
// Writes ~/.pi/agent/models.json so the pi agent uses our LLM proxy instead
// of the real provider directly.  This lets us optimize context before forwarding.

function writeModelsJson(guestBaseUrl, model) {
  const piDir = path.join(process.env.HOME || "/home/agent", ".pi", "agent");
  const modelsJsonPath = path.join(piDir, "models.json");
  try {
    fs.mkdirSync(piDir, { recursive: true });
  } catch {}

  if (!guestBaseUrl) {
    settings.LLM_PROXY_TARGET = "";
    try {
      fs.unlinkSync(modelsJsonPath);
    } catch {}
    return;
  }

  settings.LLM_PROXY_TARGET = guestBaseUrl;
  const proxyBaseUrl = `http://localhost:${PORT}/llm-proxy/v1`;

  const modelsJson = {
    providers: {
      local: {
        baseUrl: proxyBaseUrl,
        api: "openai-completions",
        apiKey: settings.OPENAI_API_KEY || "sk-local-no-key-required",
        compat: {
          supportsDeveloperRole: false,
          supportsReasoningEffort: false,
          supportsUsageInStreaming: false,
          supportsStrictMode: false,
        },
        models: [{ id: model, contextWindow: settings.CONTEXT_WINDOW }],
      },
    },
  };

  fs.writeFileSync(modelsJsonPath, JSON.stringify(modelsJson, null, 2), "utf8");
  console.log(
    `[pi] Wrote models.json: provider=local, baseUrl=${proxyBaseUrl} (proxy → ${guestBaseUrl}), model=${model}`,
  );
}

function buildPiArgs({ sessionId, extensions, systemPrompt }) {
  const guestBaseUrl = resolveBaseUrlForGuest(settings.OPENAI_BASE_URL);
  const isLocalProvider = !!guestBaseUrl;
  writeModelsJson(guestBaseUrl, settings.OPENAI_MODEL);

  const args = [
    "--mode",
    "rpc",
    "--provider",
    isLocalProvider ? "local" : "openai",
    "--model",
    settings.OPENAI_MODEL,
    "--session-id",
    sessionId,
    "--approve",
  ];

  for (const extension of extensions || []) {
    args.push("--extension", path.join(EXTENSIONS_DIR, extension));
  }
  args.push("--system-prompt", systemPrompt);

  return { args, guestBaseUrl, isLocalProvider };
}

// ─── Pi process launcher ───────────────────────────────────────────────────
// Spawns a pi agent in RPC mode and wires up stdio line-buffering, error
// logging, and a deferred prompt send.  Returns the ChildProcess.

function launchPiProcess({
  label,
  sessionId,
  extensions,
  systemPrompt,
  prompt,
  onEvent,
  onClose,
  onSpawn,
  autoCompaction = false,
  autoRetry = true,
}) {
  const { args, guestBaseUrl, isLocalProvider } = buildPiArgs({
    sessionId,
    extensions,
    systemPrompt,
  });

  console.log(
    `[${label}] Launching Pi — provider=${isLocalProvider ? "local" : "openai"}, model=${settings.OPENAI_MODEL}, base_url=${settings.OPENAI_BASE_URL || "(default)"}, resolved=${guestBaseUrl || "(default)"}`,
  );

  const agentEnv = {
    ...process.env,
    HOME: process.env.HOME || "/home/agent",
    DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS || `unix:path=/run/user/${typeof process.getuid === "function" ? process.getuid() : 1000}/bus`,
  };
  if (settings.OPENAI_API_KEY)
    agentEnv.OPENAI_API_KEY = settings.OPENAI_API_KEY;

  const proc = spawn("pi", args, {
    env: agentEnv,
    cwd: process.env.HOME || "/home/agent",
    stdio: ["pipe", "pipe", "pipe"],
  });

  if (onSpawn) onSpawn(proc);

  let stdoutBuf = "";
  proc.stdout.on("data", (chunk) => {
    stdoutBuf += chunk.toString();
    let idx;
    while ((idx = stdoutBuf.indexOf("\n")) !== -1) {
      const line = stdoutBuf.slice(0, idx).trim();
      stdoutBuf = stdoutBuf.slice(idx + 1);
      if (line) onEvent(line, proc);
    }
  });

  proc.stderr.on("data", (chunk) => {
    const text = chunk.toString().trim();
    if (text) console.error(`[${label}:err] ${text}`);
  });

  proc.on("close", (code) => {
    console.log(`[${label}] Pi exited with code ${code}`);
    if (onClose) onClose(code, proc);
  });

  // Defer RPC init messages until pi has had time to start its stdin reader.
  setTimeout(() => {
    if (!proc.stdin.writable) {
      console.error(
        `[${label}] Pi exited before RPC init — cannot send prompt`,
      );
      return;
    }
    if (autoCompaction) {
      proc.stdin.write(
        JSON.stringify({ type: "set_auto_compaction", enabled: true }) + "\n",
      );
    }
    if (autoRetry) {
      proc.stdin.write(
        JSON.stringify({ type: "set_auto_retry", enabled: true }) + "\n",
      );
    }
    if (prompt) {
      proc.stdin.write(
        JSON.stringify({
          id: `${label}-prompt-${Date.now()}`,
          type: "prompt",
          message: prompt,
          streamingBehavior: "followUp",
        }) + "\n",
      );
    }
  }, 1000);

  return proc;
}

// ─── Harness dispatch ──────────────────────────────────────────────────────
// The main session can run on a harness other than pi. Those run one process
// per turn and speak their own protocol, so their events are translated into
// the shapes the hypervisor already handles. Subagents, planning and delegation
// stay on pi: they need its long-lived RPC session.

const harnesses = require("../harnesses");

// Resume ids for one-shot harnesses, keyed by the conversation id.
const resumeIds = new Map();
// …and on disk, because a service restart (a deploy, a harness switch, a config
// change) would otherwise wipe the conversation: the agent would greet a
// follow-up as if it had never heard of it. Losing the map is exactly the bug
// this fixes, so it must not be held only in memory.
const RESUME_STORE = path.join(
  process.env.HOME || "/home/agent",
  ".local",
  "state",
  "open-computer",
  "resume-ids.json",
);

function loadResumeIds() {
  try {
    const raw = JSON.parse(fs.readFileSync(RESUME_STORE, "utf8"));
    for (const [key, id] of Object.entries(raw)) resumeIds.set(key, id);
  } catch {}
}

function rememberResume(key, id) {
  if (!key || !id) return;
  resumeIds.set(key, id);
  try {
    fs.mkdirSync(path.dirname(RESUME_STORE), { recursive: true });
    const tmp = `${RESUME_STORE}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(Object.fromEntries(resumeIds)));
    fs.renameSync(tmp, RESUME_STORE);
  } catch (e) {
    console.error(`[harness] could not persist resume ids: ${e.message}`);
  }
}

loadResumeIds();

// A new chat means a new thread: without this the harness would resume the
// previous conversation and the user's "fresh" session would still remember.
function forgetResume(key) {
  if (!key || !resumeIds.has(key)) return;
  resumeIds.delete(key);
  try {
    fs.writeFileSync(RESUME_STORE, JSON.stringify(Object.fromEntries(resumeIds)));
  } catch {}
}

// The last launch per session, so a follow-up turn can re-spawn with the same
// callbacks and the harness's resumed context.
const lastLaunch = new Map();

function launchAgentProcess(opts) {
  const harness = harnesses.get(opts.harnessName || harnesses.selected());
  if (harness.persistent) return launchPiProcess(opts);
  return launchOneShot(harness, opts);
}

function launchOneShot(harness, {
  label,
  sessionId,
  resumeKey,
  systemPrompt,
  prompt,
  model,
  onEvent,
  onClose,
  onSpawn,
}) {
  if (typeof harness.build !== "function") {
    throw new Error(`harness ${harness.name} has no build()`);
  }
  if (harness.writeInstructions) harness.writeInstructions(systemPrompt);
  // Harnesses that reach the desktop through MCP need the server registered with
  // *them*, in the guest, as the user who will run the harness. That is only
  // knowable here, at launch — see harnesses/hermes.js.
  if (typeof harness.ensureTools === "function") harness.ensureTools();

  // A resumed thread belongs to the conversation, not to one turn of it.
  const threadKey = resumeKey || sessionId;
  const resumeId = resumeIds.get(threadKey) || null;
  const { cmd, args, env } = harness.build({
    prompt,
    model: model || settings.OPENAI_MODEL,
    resumeId,
  });
  console.log(
    `[${label}] Launching ${harness.name}${resumeId ? ` (resumed ${resumeId})` : ""} — ${cmd} ${args.filter((a) => a !== prompt).join(" ")}`,
  );

  const proc = spawn(cmd, args, {
    env,
    cwd: process.env.HOME || "/home/agent",
    stdio: ["ignore", "pipe", "pipe"],
  });

  lastLaunch.set(sessionId, { harness, label, sessionId, resumeKey, systemPrompt, model, onEvent, onClose, onSpawn });
  if (onSpawn) onSpawn(proc);

  let buf = "";
  proc.stdout.on("data", (chunk) => {
    buf += chunk.toString();
    let idx;
    while ((idx = buf.indexOf("\n")) !== -1) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      let parsed = null;
      try {
        parsed = JSON.parse(line);
      } catch {}
      if (parsed && typeof parsed === "object") {
        const rid = harness.resumeIdFrom ? harness.resumeIdFrom(parsed) : null;
        if (rid) rememberResume(threadKey, rid);
        const translated = harness.translate ? harness.translate(parsed) : null;
        if (translated) onEvent(JSON.stringify(translated), proc);
      } else if (harness.translateLine) {
        const translated = harness.translateLine(line);
        if (translated) onEvent(JSON.stringify(translated), proc);
      }
    }
  });

  proc.stderr.on("data", (chunk) => {
    const text = chunk.toString().trim();
    if (!text) return;
    console.error(`[${label}:err] ${text}`);
    // Hermes reports the session id on stderr as well as in the result record.
    const m = text.match(/session_id:\s*(\S+)/);
    if (m) rememberResume(threadKey, m[1]);
  });

  proc.on("close", (code) => {
    console.log(`[${label}] ${harness.name} exited with code ${code}`);
    if (onClose) onClose(code, proc);
  });

  return proc;
}

// A follow-up prompt: pi keeps its stdin, the others start another turn that
// resumes the same harness session.
function sendAgentPrompt(prompt, sessionId) {
  const last = lastLaunch.get(sessionId);
  if (!last || last.harness.persistent) return sendRpcPrompt(prompt);
  return launchOneShot(last.harness, { ...last, prompt });
}

module.exports = {
  SYSTEM_PROMPT,
  cleanupDesktop,
  writeTrace,
  rotateTraceIfNeeded,
  TRACE_MAX_BYTES,
  sendRpcPrompt,
  writeModelsJson,
  buildPiArgs,
  launchPiProcess,
  launchAgentProcess,
  sendAgentPrompt,
  forgetResume,
};

