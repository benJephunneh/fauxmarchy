/**
 * Harness selection and Codex login, from the config panel.
 *
 * The chat box runs whichever harness the agent was created with. Until now that
 * was a CLI-only decision, which meant a user staring at the desktop had no way to
 * switch to Codex — the one harness that authenticates with a ChatGPT
 * subscription instead of an API key.
 *
 * These routes make the choice, and the login that Codex needs, reachable from
 * the config button.
 */

const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync, spawn } = require("child_process");

const harnesses = require("../harnesses");

// EnvironmentFile= in the unit; the service reads it on restart, so this is where
// a harness choice has to land for it to survive.
const AGENT_ENV = path.join(process.env.HOME || os.homedir(), "agent.env");
const MCP_BUNDLE = "/opt/open-computer/mcp-server.cjs";

const KNOWN = ["pi", "hermes", "codex", "omarchy"];

function run(cmd, args, timeout = 5000) {
  const r = spawnSync(cmd, args, {
    encoding: "utf8",
    timeout,
    env: { ...process.env, HOME: process.env.HOME || os.homedir() },
    stdio: ["ignore", "pipe", "pipe"],
  });
  return { ok: r.status === 0, out: `${r.stdout || ""}${r.stderr || ""}`.trim() };
}

/**
 * What a harness looks like from inside the guest, as this user.
 *
 * "Installed" is not the same as "usable": Codex can be present and still be
 * logged out, which is precisely the state a new agent is in.
 */
function describe(name) {
  if (name === "pi") {
    const v = run("/usr/local/bin/pi", ["--version"]);
    return { name, installed: v.ok, version: v.ok ? v.out.split("\n")[0] : null, state: v.ok ? "ready" : "not installed" };
  }
  if (name === "codex") {
    const v = run("/usr/local/bin/codex", ["--version"], 15000);
    if (!v.ok) return { name, installed: false, version: null, state: "not installed" };
    const login = run("/usr/local/bin/codex", ["login", "status"], 15000);
    const loggedIn = /logged in/i.test(login.out) && !/not logged in/i.test(login.out);
    return {
      name,
      installed: true,
      version: v.out.split("\n")[0],
      state: loggedIn ? "ready" : "needs login",
      account: loggedIn ? login.out.split("\n")[0] : null,
      login: loggedIn ? "chatgpt" : null,
    };
  }
  if (name === "hermes") {
    const v = run("hermes", ["--version"]);
    return { name, installed: v.ok, version: v.ok ? v.out.split("\n")[0] : null, state: v.ok ? "ready" : "not installed" };
  }
  const v = run("omarchy-default-agent", []);
  return { name, installed: v.ok, version: v.ok ? v.out : null, state: v.ok ? "ready" : "not installed" };
}

function writeHarness(name) {
  let lines = [];
  try {
    lines = fs
      .readFileSync(AGENT_ENV, "utf8")
      .split("\n")
      .filter((l) => !l.startsWith("AGENT_HARNESS="));
  } catch {
    lines = [];
  }
  while (lines.length && lines[lines.length - 1] === "") lines.pop();
  lines.push(`AGENT_HARNESS=${name}`);
  fs.writeFileSync(AGENT_ENV, lines.join("\n") + "\n", { mode: 0o600 });
}

/**
 * Start Codex's device-code login, headless, and report the code it prints.
 *
 * The default `codex login` redirects to 127.0.0.1:1455 *inside the guest*, so the
 * host's browser can never finish it without a forwarded port. `--device-auth`
 * prints a short code instead: the user types it at auth.openai.com in whatever
 * browser they already have open, and nothing has to be reachable from outside.
 *
 * The process is detached and its output goes to a file, so the panel can read the
 * code out of it and show it — no terminal window to chase, and no timeout if the
 * user takes a minute to finish.
 */
const LOGIN_LOG = "/tmp/codex-device-login.log";

function startCodexDeviceLogin() {
  try {
    fs.writeFileSync(LOGIN_LOG, "");
  } catch {
    /* a stale file is fine; we truncate below anyway */
  }
  const fd = fs.openSync(LOGIN_LOG, "a");
  const proc = spawn("/usr/local/bin/codex", ["login", "--device-auth"], {
    detached: true,
    stdio: ["ignore", fd, fd],
    env: { ...process.env, HOME: process.env.HOME || os.homedir() },
  });
  proc.unref();
  return proc.pid;
}

function codexLoginState() {
  let text = "";
  try {
    text = fs.readFileSync(LOGIN_LOG, "utf8");
  } catch {
    text = "";
  }
  // Codex colourises this output; ANSI codes sit between the escapes and the text
  // and would otherwise end up inside the URL handed to the user.
  const plain = text.replace(/\x1b\[[0-9;]*[A-Za-z]/g, "");
  // Device codes look like PYYK-OFPIN; the URL is printed just above it.
  const code = (plain.match(/\b([A-Z0-9]{4,8}-[A-Z0-9]{4,8})\b/) || [])[1] || null;
  const url = (plain.match(/https:\/\/auth\.openai\.com\/\S+/) || [])[0] || null;
  const info = describe("codex");
  return {
    state: info.state,
    ready: info.state === "ready",
    url,
    code,
    log: text.slice(-1200),
  };
}

function registerHarnessRoutes(app, { restart }) {
  app.get("/api/v1/harness", (_req, res) => {
    const selected = harnesses.selected();
    const selectedAdapter = harnesses.get(selected);
    res.json({
      selected,
      // Whether the chat needs a provider key at all. Codex logs in instead, and
      // the UI must not nag for a key it will never use.
      requires_api_key: !selectedAdapter || selectedAdapter.requiresApiKey !== false,
      available: harnesses.list ? harnesses.list() : KNOWN,
      harnesses: KNOWN.map(describe),
      mcp_bundle: fs.existsSync(MCP_BUNDLE),
    });
  });

  app.post("/api/v1/harness", (req, res) => {
    const name = String(req.body?.harness || "").trim();
    if (!KNOWN.includes(name)) {
      return res.status(400).json({ error: `unknown harness '${name}'`, available: KNOWN });
    }
    const info = describe(name);
    if (!info.installed) {
      return res.status(400).json({ error: `${name} is not installed in this agent`, harness: info });
    }
    try {
      writeHarness(name);
    } catch (err) {
      return res.status(500).json({ error: `could not write ${AGENT_ENV}: ${err.message}` });
    }
    console.log(`[harness] selected ${name}; restarting to pick it up`);
    res.json({ status: "ok", harness: name, restarting: true, next: `chat now runs ${name}` });
    // Restart after the response is on the wire: the socket drops either way.
    setTimeout(() => restart && restart(), 400);
  });

  app.post("/api/v1/harness/codex/login", (_req, res) => {
    const info = describe("codex");
    if (!info.installed) return res.status(400).json({ error: "codex is not installed in this agent" });
    if (info.state === "ready") return res.json({ status: "ready", state: "ready", message: "Codex is already logged in." });
    try {
      startCodexDeviceLogin();
    } catch (err) {
      return res.status(500).json({ error: `could not start codex login: ${err.message}` });
    }
    res.json({ status: "started", message: "Waiting for the device code…" });
  });

  // Poll target for the panel: the code appears a second or two after the process
  // starts, and the state flips to ready once the user finishes in the browser.
  app.get("/api/v1/harness/codex/login", (_req, res) => {
    res.json(codexLoginState());
  });

  // ── Model and reasoning effort ───────────────────────────────────────────
  // Only harnesses that own their configuration expose this. The catalog comes
  // from the installed binary, not from this repo, so a model released after
  // this build still shows up instead of being invisible until an update.

  app.get("/api/v1/harness/model", (_req, res) => {
    const name = harnesses.selected();
    const adapter = harnesses.get(name);
    if (!adapter || !adapter.hasModelPicker) {
      return res.json({ harness: name, available: false });
    }
    const catalog = adapter.listModels();
    const current = typeof adapter.readSettings === "function" ? adapter.readSettings() : null;
    if (!catalog.ok) {
      return res.json({ harness: name, available: true, models: [], error: catalog.error, current });
    }
    res.json({ harness: name, available: true, models: catalog.models, current });
  });

  app.post("/api/v1/harness/model", (req, res) => {
    const name = harnesses.selected();
    const adapter = harnesses.get(name);
    if (!adapter || !adapter.hasModelPicker) {
      return res.status(400).json({ error: `the ${name} harness has no model picker` });
    }
    const { model, effort } = req.body || {};
    const catalog = adapter.listModels();
    if (!catalog.ok) return res.status(500).json({ error: catalog.error });

    const chosen = catalog.models.find((m) => m.slug === model);
    if (!chosen) {
      return res.status(400).json({
        error: `unknown model '${model}' for this account`,
        available: catalog.models.map((m) => m.slug),
      });
    }
    const wanted = effort || chosen.default_effort || "medium";
    if (!chosen.efforts.includes(wanted)) {
      // Effort levels differ per model — "max" exists on the newest slugs and not
      // on older ones — so this is checked against the chosen model's list.
      return res.status(400).json({
        error: `${wanted} is not a reasoning level for ${model}`,
        available: chosen.efforts,
      });
    }

    let next;
    try {
      next = adapter.setConfigKeys({ model, model_reasoning_effort: wanted });
    } catch (err) {
      return res.status(500).json({ error: `could not write ${adapter.readSettings?.().config_path || "config"}: ${err.message}` });
    }
    console.log(`[harness] ${name}: model=${next.model} effort=${next.effort} tier=${next.service_tier || "(default)"}`);
    res.json({ status: "ok", current: next, applies: "the next turn" });
  });
}

module.exports = { registerHarnessRoutes, describe, KNOWN };
