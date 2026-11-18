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
 * Put `codex login` on the desktop.
 *
 * Codex authenticates through a browser redirect to 127.0.0.1 inside the guest,
 * so completing it in the host browser is not possible without forwarding a port.
 * Opening it in a terminal on the desktop keeps the flow where the user already
 * is — they are watching that desktop — and leaves the printed URL visible.
 */
function openCodexLogin() {
  const args = ["-e", "codex", "login"];
  const proc = spawn("foot", args, {
    detached: true,
    stdio: "ignore",
    env: { ...process.env, HOME: process.env.HOME || os.homedir() },
  });
  proc.unref();
  return true;
}

function registerHarnessRoutes(app, { restart }) {
  app.get("/api/v1/harness", (_req, res) => {
    res.json({
      selected: harnesses.selected(),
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
    try {
      openCodexLogin();
    } catch (err) {
      return res.status(500).json({ error: `could not open a terminal: ${err.message}` });
    }
    res.json({
      status: "opened",
      message: "A terminal is running `codex login` on the desktop. Finish the browser step, then press Refresh.",
    });
  });
}

module.exports = { registerHarnessRoutes, describe, KNOWN };
