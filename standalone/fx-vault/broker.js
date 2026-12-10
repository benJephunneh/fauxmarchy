#!/usr/bin/env node
/**
 * fx-vault — extracted credential broker, development baseline only.
 * Historical comments below describe the original VM-specific design, not
 * guarantees for host-side consumers. See SECURITY.md before enabling anything.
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
const { effectDigest, sameDigest, shortDigest, normaliseOrigin } = require("./digest");
const { createNtfyTransport } = require("./transport/ntfy");
const sealed = require("./sealed");

const HOME = os.homedir();
const CONFIG_PATH = process.env.FX_VAULT_CONFIG || path.join(HOME, ".config/fx-vault-dev/vault.json");
const TOKEN_PATH = process.env.FX_VAULT_TOKEN || path.join(HOME, ".config/fx-vault-dev/vault.token");
const STATE_DIR = process.env.FX_VAULT_STATE || path.join(HOME, ".local/state/fx-vault-dev");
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
    // Carried through unchanged: loadConfig validates accounts, but the transport is
    // the seam and its own module is the thing that knows what it needs.
    transport: raw.transport || null,
    // "sealed" means the phone decrypts and the host holds no store key. It is the
    // default whenever a phone transport is configured, because a plain "approve"
    // is an authorization the relay itself could mint.
    answerMode: raw.answer_mode || (raw.transport && raw.transport.type === "ntfy" ? "sealed" : "plain"),
    sealedIdentity: raw.sealed_identity || path.join(HOME, ".config/fx-vault-dev/broker.agekey"),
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
function createBroker({
  config,
  readSecret,
  audit = () => {},
  now = Date.now,
  onRequest = () => {},
  // The phone flow. `required` means this broker will not accept an unsealed
  // "approve": possession of the key (and a fingerprint) is the authorization,
  // so an answer the relay could forge is not an answer.
  sealedBox = null,
  // Injected so tests do not need the age binary.
  unseal = sealed.unsealBase64,
}) {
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
    request({ account, reason, site, origin, effect, purpose }) {
      const acct = config.accounts[account];
      if (!acct) return { error: `no such account: ${account}`, status: 404 };
      if (!reason || !String(reason).trim()) return { error: "a reason is required", status: 400 };

      // An effect is required: "let the agent have the password" is not an action,
      // it is a permission, and permissions cannot be approved meaningfully.
      if (!effect || typeof effect !== "object" || !effect.tool) {
        return { error: "an effect with a tool is required", status: 400 };
      }

      const normalised = normaliseOrigin(origin || acct.origin);
      if (normalised && normalised.error) return { error: normalised.error, status: 400 };
      const originValue = normalised ? normalised.origin : null;
      if (acct.site && site && site !== acct.site) {
        return { error: `account ${account} is bound to ${acct.site}, not ${site}`, status: 403 };
      }
      // A host-only binding stays supported: it is what the older configs recorded,
      // and it still refuses a look-alike host, just less precisely than an origin.
      if (acct.site && originValue && new URL(originValue).host !== acct.site) {
        return { error: `account ${account} is bound to ${acct.site}, not ${new URL(originValue).host}`, status: 403 };
      }
      if (acct.origin) {
        const bound = normaliseOrigin(acct.origin);
        if (!bound || bound.error) return { error: `account ${account} has a bad bound origin`, status: 500 };
        if (!originValue || originValue !== bound.origin) {
          return { error: `account ${account} is bound to ${bound.origin}, not ${originValue || "no origin"}`, status: 403 };
        }
      }

      // Computed here, from the fields, never accepted from the caller: an
      // agent-supplied digest would be a signature on the agent's own work.
      const digest = effectDigest({ account, origin: originValue, effect });

      const id = newId();
      const req = {
        id,
        account,
        passPath: acct.path,
        origin: originValue,
        site: acct.site || site || null,
        purpose: purpose ? String(purpose).slice(0, 120) : null,
        effect: { tool: String(effect.tool), argv: Array.isArray(effect.argv) ? effect.argv.map(String) : [] },
        digest,
        code: newId(), // one-time answer code, handed to the transport only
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
      audit({
        event: "requested",
        id,
        account,
        origin: req.origin,
        digest: req.digest,
        tool: req.effect.tool,
        reason: req.reason,
      });
      try {
        onRequest(req);
      } catch (err) {
        audit({ event: "notify_failed", id, account, error: err.message });
      }
      // No code, no digest echo beyond the short form: the guest already knows what
      // it asked for, and a response it cannot mint is a response it cannot replay.
      return {
        status: 200,
        body: {
          id,
          account,
          origin: req.origin,
          short_digest: shortDigest(req.digest),
          expires_at: req.expiresAt,
          ttl_seconds: REQUEST_TTL_SECONDS,
        },
      };
    },

    status({ id }) {
      const { req, error, status } = findLive(id);
      if (error) return { error, status };
      return {
        status: 200,
        body: {
          id: req.id,
          state: req.state,
          account: req.account,
          origin: req.origin,
          purpose: req.purpose,
          effect: req.effect,
          digest: req.digest,
          short_digest: shortDigest(req.digest),
        },
      };
    },

    /** Humans only — served on the unix socket. */
    decide({ id, approve, by = "local", secret = null }) {
      const { req, error, status } = findLive(id);
      if (error) return { error, status };
      if (req.state !== "pending") return { error: `request is ${req.state}`, status: 409 };
      req.state = approve ? "approved" : "denied";
      req.decidedBy = by;
      if (approve) {
        req.grantExpiresAt = now() + config.ttlSeconds * 1000;
        // Held in memory only, and dropped on the single redemption that follows.
        // A broker that persisted this would be a second password store with worse
        // crypto than the one it was trying to avoid.
        if (secret) req.secret = String(secret);
      }
      audit({
        event: approve ? "approved" : "denied",
        id,
        account: req.account,
        by,
        delivered: Boolean(secret),
      });
      return { status: 200, body: { id, state: req.state, redeem_by: req.grantExpiresAt } };
    },

    /**
     * Turn one answer from a transport into a decision.
     *
     *     approve <id> <code>              the host will read pass itself
     *     deny    <id> <code>              refuse
     *     sealed  <id> <code> <base64>     the phone read it; here is the box
     *
     * Ids and codes are compared here, not in each transport, so a new transport
     * cannot invent its own weaker rules.
     */
    async acceptAnswer({ text, by = "remote" }) {
      const words = String(text || "").trim().split(/\s+/);
      const verb = (words[0] || "").toLowerCase();
      const id = words[1] || "";
      const code = words[2] || "";

      if (!["approve", "deny", "sealed"].includes(verb)) {
        return { error: "not an answer I understand", status: 400 };
      }
      const expected = this.codeFor(id);
      if (!expected) return { error: "no pending request with that id", status: 404 };
      if (code !== expected) {
        audit({ event: "wrong_code", id, by });
        return { error: "wrong answer code", status: 403 };
      }

      if (verb === "deny") {
        // A false denial fails closed, so it needs no sealed box — a relay that can
        // read the topic can waste a request but cannot authorize one.
        return this.decide({ id, approve: false, by });
      }

      if (verb === "approve") {
        if (sealedBox && sealedBox.required) {
          audit({ event: "unsealed_approve_refused", id, by });
          return {
            error: "this broker only accepts sealed answers — approve from the phone app, not from the relay",
            status: 403,
          };
        }
        return this.decide({ id, approve: true, by });
      }

      // verb === "sealed"
      const blob = words.slice(3).join("");
      let plaintext;
      try {
        plaintext = await unseal(sealedBox && sealedBox.identity, blob);
      } catch (err) {
        audit({ event: "unseal_failed", id, by, error: err.message });
        return { error: `could not open the sealed answer: ${err.message}`, status: 400 };
      }
      const opened = sealed.unpackSecret(plaintext);
      if (opened.error) {
        audit({ event: "sealed_malformed", id, by });
        return { error: opened.error, status: 400 };
      }
      if (opened.id !== id || opened.nonce !== code) {
        // The box is genuine but belongs to another request, or was minted with a
        // different nonce. Either way it is not an answer to this question.
        audit({ event: "sealed_wrong_request", id, by, box_id: opened.id });
        return { error: "this sealed answer belongs to a different request", status: 403 };
      }
      return this.decide({ id, approve: true, by, secret: opened.secret });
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
    async redeem({ id, origin, effect }) {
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
      // The effect in the redeem call is recomputed and compared against what was
      // approved. This is the whole point: an approval for one action cannot be
      // spent on another, because the other action has a different digest.
      if (!effect || typeof effect !== "object" || !effect.tool) {
        return { error: "an effect with a tool is required to redeem", status: 400 };
      }
      const normalised = normaliseOrigin(origin || req.origin);
      const originValue = normalised && !normalised.error ? normalised.origin : null;
      const digest = effectDigest({ account: req.account, origin: originValue, effect });
      if (!sameDigest(digest, req.digest)) {
        audit({
          event: "digest_mismatch",
          id,
          account: req.account,
          approved: req.digest,
          attempted: digest,
          tool: String(effect.tool),
        });
        return { error: "this is not the action that was approved", status: 403 };
      }

      // A delivered secret wins: the phone already decrypted it, so this host has
      // no reason to touch pass — and no key with which to.
      let secret = req.secret || null;
      delete req.secret;
      if (!secret) {
        const acct = config.accounts[req.account];
        try {
          secret = await readSecret(acct.path);
        } catch (err) {
          audit({ event: "read_failed", id, account: req.account, error: err.message });
          return { error: `could not read ${acct.path}: ${err.message}`, status: 500 };
        }
      }
      req.state = "used";
      audit({ event: "redeemed", id, account: req.account });
      return { status: 200, body: { id, account: req.account, secret } };
    },

    /** The key the phone seals to. Public by design; the phone pins it. */
    publicKey() {
      return sealedBox ? sealedBox.publicKey : null;
    },

    /** True when an unsealed "approve" will be refused. */
    acceptsSealedOnly() {
      return Boolean(sealedBox && sealedBox.required);
    },

    /** For transports. Never served on the guest listener. */
    codeFor(id) {
      const req = requests.get(id);
      return req && req.state === "pending" ? req.code : null;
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
          origin: r.origin,
          purpose: r.purpose,
          effect: r.effect,
          digest: r.digest,
          short_digest: shortDigest(r.digest),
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

// Retained for the authentication-hardening phase; deliberately not exported or invoked.
function legacyStart({ configPath, tokenPath, stateDir, log = console.log } = {}) {
  const config = loadConfig(configPath || CONFIG_PATH);
  const token = readToken(tokenPath || TOKEN_PATH);
  if (!token) {
    throw new Error(
      `no guest token at ${tokenPath || TOKEN_PATH} — create one with ` +
        `'head -c 32 /dev/urandom | base64' and chmod 600`,
    );
  }
  // The transport is a seam: local approval is the unix socket, the phone is ntfy.
  // Both end in the same decide(), so the state machine does not know or care which
  // one a human used.
  const transport = config.transport && config.transport.type === "ntfy"
    ? createNtfyTransport({
        // Config files are snake_case; the module is camelCase. Mapping explicitly
        // is the difference between talking to your own relay and, silently, to
        // ntfy.sh — which is what a missing base_url would have meant.
        baseUrl: config.transport.base_url,
        topic: config.transport.topic,
        replyTopic: config.transport.reply_topic,
        token: config.transport.token,
        actionToken: config.transport.action_token,
        allowPublic: config.transport.allow_public === true,
        pollSeconds: config.transport.poll_seconds,
        log,
      })
    : null;

  // In sealed mode the host owns an age keypair and nothing else: it can open a box
  // the phone addressed to it, and cannot read the password store at all.
  let sealedBox = null;
  if (config.answerMode === "sealed") {
    if (!sealed.haveAge()) {
      throw new Error(
        "answer_mode is \"sealed\" but age is not installed — install it (pacman -S age) " +
          "or set answer_mode to \"plain\" to let the host read pass itself",
      );
    }
    const { identity, publicKey } = sealed.ensureIdentity(config.sealedIdentity);
    sealedBox = { identity, publicKey, required: true };
    log(`[vault] sealed answers on; host public key ${publicKey}`);
  }

  const broker = createBroker({
    config,
    sealedBox,
    readSecret: passReader(config.passCommand),
    audit: auditWriter(path.join(stateDir || STATE_DIR, "vault.log")),
    onRequest: (req) => {
      if (transport) {
        transport.notify(req, broker).catch((err) => log(`[vault] could not reach the phone: ${err.message}`));
        return;
      }
      // Local-only: a desktop notification is the doorbell; fx-vault is the door.
      try {
        execFile("notify-send", ["-u", "critical", "-a", "fx-vault development",
          `${req.account} wants your password`, `${req.effect.tool} — ${req.reason}`], () => {});
      } catch (_) {
        // A dead notification daemon must not fail the request.
      }
    },
  });

  if (transport) transport.start(broker);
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

function start() {
  throw new Error("Production startup is disabled in this extraction baseline; use npm test with synthetic credentials.");
}

module.exports = {
  createBroker, loadConfig, passReader, readToken, start,
  guestServer, hostServer, DEFAULT_TTL_SECONDS,
};

if (require.main === module) {
  console.error("Production startup is disabled in this extraction baseline; use npm test with synthetic credentials.");
  process.exitCode = 78;
}
