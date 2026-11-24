#!/usr/bin/env node
/**
 * fx-vault — a credential broker for the Fauxmarchy guest.
 *
 * The problem it solves: the agent needs to sign in somewhere, and the two
 * available answers are both bad. Put the password in the guest and every backup,
 * every `--keep-home` copy and every prompt the agent reads becomes a leak path.
 * Or give the agent your `pass` passphrase, which turns a one-time approval into a
 * standing permission.
 *
 * So the password never leaves this host. The guest writes to a TCP listener that
 * can only ask (no approvals), a human approves over a unix socket that the guest
 * cannot open, and the secret is handed out once, for one named account, within a
 * TTL, with the reason recorded.
 *
 * Two listeners, deliberately:
 *   127.0.0.1:PORT  (slirp 10.0.2.2) — the guest. /request, /status, /redeem.
 *   unix socket in the user's home       — the human. /approve, /deny, /list.
 * The guest has no path to the second one, so "the agent approved its own request"
 * is not a policy the broker enforces, it is a shape it cannot express.
 */

const http = require("node:http");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const { execFile } = require("node:child_process");

const HOME = os.homedir();
const CONFIG_PATH = process.env.FX_VAULT_CONFIG || path.join(HOME, ".config/fauxmarchy/vault.json");
const TOKEN_PATH = process.env.FX_VAULT_TOKEN || path.join(HOME, ".config/fauxmarchy/vault.token");
const STATE_DIR = process.env.FX_VAULT_STATE || path.join(HOME, ".local/state/fauxmarchy");
const AUDIT_PATH = path.join(STATE_DIR, "vault.log");

const DEFAULT_TTL_SECONDS = 120;
const REQUEST_TTL_SECONDS = 300;

function loadConfig(file = CONFIG_PATH) {
  const raw = JSON.parse(fs.readFileSync(file, "utf8"));
  const accounts = raw.accounts || {};
  for (const [name, acct] of Object.entries(accounts)) {
    if (!acct || typeof acct.path !== "string" || !acct.path) {
      throw new Error(`account "${name}" has no pass path`);
    }
  }
  return {
    port: raw.port || 7788,
    socket: raw.socket || path.join(STATE_DIR, "vault.sock"),
    ttlSeconds: raw.ttl_seconds || DEFAULT_TTL_SECONDS,
    passCommand: raw.pass_command || "pass",
    accounts,
  };
}

const newId = () => crypto.randomBytes(6).toString("hex");



/**
 * The whole state machine, with its side effects injected.
 *
 * `readSecret` is the only thing that touches `pass`; every test uses a fake, so
 * the tests never need a GPG key and the real path is one small function.
 */
function createBroker({ config, readSecret, audit = () => {}, now = Date.now }) {
  const requests = new Map(); // id -> request

  function expired(req) {
    return now() > req.expiresAt;
  }

  function findLive(id) {
    const req = requests.get(id);
    if (!req) return { error: "unknown request", status: 404 };
    if (req.state === "pending" && expired(req)) {
      req.state = "expired";
      audit({ event: "expired", id, account: req.account });
    }
    return { req };
  }

  return {
    /** What the guest is allowed to do: ask. */
    request({ account, reason, site }) {
      const acct = config.accounts[account];
      if (!acct) return { error: `no such account: ${account}`, status: 404 };
      if (!reason || !String(reason).trim()) return { error: "a reason is required", status: 400 };
      if (acct.site && site && site !== acct.site) {
        return { error: `account ${account} is bound to ${acct.site}, not ${site}`, status: 403 };
      }
      const id = newId();
      const req = {
        id,
        account,
        site: acct.site || site || null,
        reason: String(reason).slice(0, 500),
        state: "pending",
        createdAt: now(),
        expiresAt: now() + REQUEST_TTL_SECONDS * 1000,
        grantExpiresAt: 0,
      };
      // One live request per account: a queue of five identical questions is how a
      // tired human learns to click yes without reading.
      for (const [otherId, other] of requests) {
        if (other.account === account && other.state === "pending") {
          other.state = "superseded";
          audit({ event: "superseded", id: otherId, account });
        }
      }
      requests.set(id, req);
      audit({ event: "requested", id, account, site: req.site, reason: req.reason });
      return { status: 200, body: { id, account, site: req.site, expires_at: req.expiresAt, ttl_seconds: REQUEST_TTL_SECONDS } };
    },

    status({ id }) {
      const { req, error, status } = findLive(id);
      if (error) return { error, status };
      return { status: 200, body: { id: req.id, state: req.state, account: req.account, site: req.site } };
    },

    /** Humans only — served on the unix socket. */
    decide({ id, approve, by = "local" }) {
      const { req, error, status } = findLive(id);
      if (error) return { error, status };
      if (req.state !== "pending") return { error: `request is ${req.state}`, status: 409 };
      req.state = approve ? "approved" : "denied";
      req.decidedBy = by;
      if (approve) req.grantExpiresAt = now() + config.ttlSeconds * 1000;
      audit({ event: approve ? "approved" : "denied", id, account: req.account, by });
      return { status: 200, body: { id, state: req.state, redeem_by: req.grantExpiresAt } };
    },

    /**
     * One use. The secret is read here, handed back once, never stored: a broker
     * that kept a copy would just be a second password store with worse crypto.
     *
     * No grant string is required. The guest already holds a bearer token, so a
     * second secret delivered to the human would only have to be retyped into the
     * very machine being authorized — ceremony, not security. What binds a
     * redemption to a human is the approved state and its short expiry.
     */
    async redeem({ id }) {
      const { req, error, status } = findLive(id);
      if (error) return { error, status };
      if (req.state === "denied") return { error: "denied", status: 403 };
      if (req.state === "used") return { error: "already used", status: 409 };
      if (req.state !== "approved") return { error: `not approved (${req.state})`, status: 409 };
      if (now() > req.grantExpiresAt) {
        req.state = "expired";
        audit({ event: "grant_expired", id, account: req.account });
        return { error: "approval expired", status: 410 };
      }
      const acct = config.accounts[req.account];
      let secret;
      try {
        secret = await readSecret(acct.path);
      } catch (err) {
        audit({ event: "read_failed", id, account: req.account, error: err.message });
        return { error: `could not read ${acct.path}: ${err.message}`, status: 500 };
      }
      req.state = "used";
      audit({ event: "redeemed", id, account: req.account });
      return { status: 200, body: { id, account: req.account, secret } };
    },

    list() {
      const items = [...requests.values()]
        .filter((r) => r.state === "pending" || r.state === "approved")
        .map((r) => ({
          id: r.id,
          account: r.account,
          site: r.site,
          reason: r.reason,
          state: r.state,
          age_seconds: Math.round((now() - r.createdAt) / 1000),
        }));
      return { status: 200, body: { items } };
    },
  };
}

/** `pass show` prints the password on line one; everything after it is metadata. */
function passReader(command) {
  return (passPath) =>
    new Promise((resolve, reject) => {
      if (!/^[A-Za-z0-9._/@-]+$/.test(passPath)) return reject(new Error("implausible pass path"));
      execFile(command, ["show", passPath], { timeout: 10_000 }, (err, stdout, stderr) => {
        if (err) return reject(new Error((stderr || err.message || "").trim().split("\n")[0] || "pass failed"));
        const first = String(stdout).split("\n")[0];
        if (!first) return reject(new Error("entry is empty"));
        resolve(first);
      });
    });
}

function auditWriter(file) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  return (record) => {
    try {
      fs.appendFileSync(file, JSON.stringify({ at: new Date().toISOString(), ...record }) + "\n", { mode: 0o600 });
    } catch (_) {
      // An audit log that throws would take the broker down with it; the request
      // itself is still governed by the state machine.
    }
  };
}

function readToken(file = TOKEN_PATH) {
  try {
    const token = fs.readFileSync(file, "utf8").trim();
    return token || null;
  } catch (_) {
    return null;
  }
}

function send(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(payload) });
  res.end(payload);
}

async function readJson(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 16 * 1024) throw new Error("body too large");
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

function guestServer({ broker, token, log = console.log }) {
  return http.createServer(async (req, res) => {
    const auth = req.headers.authorization || "";
    const offered = auth.startsWith("Bearer ") ? auth.slice(7) : "";
    if (!token || offered.length !== token.length || !crypto.timingSafeEqual(Buffer.from(offered), Buffer.from(token))) {
      log(`[vault] unauthenticated ${req.method} ${req.url}`);
      return send(res, 401, { error: "unauthorized" });
    }
    try {
      const url = new URL(req.url, "http://127.0.0.1");
      if (req.method === "POST" && url.pathname === "/request") {
        const out = broker.request(await readJson(req));
        return send(res, out.status, out.body || { error: out.error });
      }
      if (req.method === "GET" && url.pathname.startsWith("/request/")) {
        const out = broker.status({ id: url.pathname.slice("/request/".length) });
        return send(res, out.status, out.body || { error: out.error });
      }
      if (req.method === "POST" && url.pathname === "/redeem") {
        const out = await broker.redeem(await readJson(req));
        return send(res, out.status, out.body || { error: out.error });
      }
      // Approvals are not here on purpose: the guest cannot reach the unix socket.
      return send(res, 404, { error: "not found" });
    } catch (err) {
      log(`[vault] ${req.method} ${req.url} failed: ${err.message}`);
      return send(res, 400, { error: err.message });
    }
  });
}

function hostServer({ broker, log = console.log }) {
  return http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, "http://unix");
      if (req.method === "GET" && url.pathname === "/list") {
        const out = broker.list();
        return send(res, out.status, out.body);
      }
      const m = url.pathname.match(/^\/(approve|deny)\/([a-f0-9]+)$/);
      if (req.method === "POST" && m) {
        const out = broker.decide({ id: m[2], approve: m[1] === "approve", by: "local" });
        return send(res, out.status, out.body || { error: out.error });
      }
      return send(res, 404, { error: "not found" });
    } catch (err) {
      log(`[vault] host ${req.method} ${req.url} failed: ${err.message}`);
      return send(res, 400, { error: err.message });
    }
  });
}

function start({ configPath, tokenPath, stateDir, log = console.log } = {}) {
  const config = loadConfig(configPath || CONFIG_PATH);
  const token = readToken(tokenPath || TOKEN_PATH);
  if (!token) {
    throw new Error(
      `no guest token at ${tokenPath || TOKEN_PATH} — create one with ` +
        `'head -c 32 /dev/urandom | base64' and chmod 600`,
    );
  }
  const broker = createBroker({
    config,
    readSecret: passReader(config.passCommand),
    audit: auditWriter(path.join(stateDir || STATE_DIR, "vault.log")),
  });
  const guest = guestServer({ broker, token, log });
  guest.listen(config.port, "127.0.0.1", () => log(`[vault] guest listener on 127.0.0.1:${config.port}`));

  const sock = config.socket;
  fs.mkdirSync(path.dirname(sock), { recursive: true });
  if (fs.existsSync(sock)) fs.unlinkSync(sock);
  const host = hostServer({ broker, log });
  host.listen(sock, () => {
    fs.chmodSync(sock, 0o600);
    log(`[vault] approval socket at ${sock}`);
  });
  return { broker, guest, host, config };
}

module.exports = {
  createBroker, loadConfig, passReader, readToken, start,
  guestServer, hostServer, DEFAULT_TTL_SECONDS,
};

if (require.main === module) {
  const { guest, host } = start();
  process.on("SIGTERM", () => { guest.close(); host.close(); process.exit(0); });
}
