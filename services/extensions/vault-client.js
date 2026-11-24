/**
 * Talks to the credential broker on the host.
 *
 * The guest reaches it at 10.0.2.2, which is the QEMU user-network alias for the
 * host's loopback — so the broker is not on the LAN and not on the internet, and
 * nothing here needs a tunnel.
 *
 * The token is read from tmpfs at call time, exactly like the mail key: injected by
 * `up`, absent from every disk image, one line, owner-readable.
 *
 * Everything returns a result object rather than throwing into the tool loop. A
 * broker that is not running should read as a sentence, because the agent's next
 * move depends on knowing whether it was refused or simply could not ask.
 */
"use strict";

const fs = require("fs");
const http = require("http");

const TOKEN_PATHS = ["/run/fauxmarchy/vault.token", "/etc/fauxmarchy/vault.token"];
const DEFAULT_HOST = process.env.FX_VAULT_HOST || "10.0.2.2";
const DEFAULT_PORT = Number(process.env.FX_VAULT_PORT || 7788);
const REQUEST_TIMEOUT_MS = 15000;

function tokenCandidates(opts = {}) {
  const explicit = opts.tokenFile || process.env.FX_VAULT_TOKEN_FILE;
  return explicit ? [explicit] : TOKEN_PATHS;
}

function tokenFile(opts = {}) {
  const candidates = tokenCandidates(opts);
  return candidates.find((file) => {
    try { return fs.statSync(file).isFile(); } catch { return false; }
  }) || candidates[0];
}

function readToken(opts = {}) {
  const file = tokenFile(opts);
  let text;
  try {
    text = fs.readFileSync(file, "utf8").trim();
  } catch (err) {
    return {
      ok: false,
      error:
        `No broker credential readable at ${file} (${err.code || err.message}). ` +
        "The operator provisions it at machine start; do not try to create or guess one.",
    };
  }
  if (!text) return { ok: false, error: `Broker credential ${file} is empty.` };
  return { ok: true, token: text, file };
}

function call(path, { method = "GET", body, opts = {} } = {}) {
  const auth = readToken(opts);
  if (!auth.ok) return Promise.resolve({ ok: false, status: 0, error: auth.error });

  const payload = body === undefined ? null : JSON.stringify(body);
  const host = opts.host || DEFAULT_HOST;
  const port = opts.port || DEFAULT_PORT;

  return new Promise((resolve) => {
    const req = http.request(
      {
        host,
        port,
        path,
        method,
        timeout: REQUEST_TIMEOUT_MS,
        headers: {
          Authorization: `Bearer ${auth.token}`,
          ...(payload ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) } : {}),
        },
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let data;
          try { data = JSON.parse(text); } catch { data = { raw: text }; }
          if (res.statusCode >= 400) {
            resolve({ ok: false, status: res.statusCode, error: data.error || `HTTP ${res.statusCode}` });
          } else {
            resolve({ ok: true, status: res.statusCode, data });
          }
        });
      },
    );
    req.on("timeout", () => req.destroy(new Error("the broker did not answer in time")));
    req.on("error", (err) => {
      resolve({
        ok: false,
        status: 0,
        error:
          `Could not reach the credential broker at ${host}:${port} (${err.code || err.message}). ` +
          "It runs on the host, outside this machine; do not try to work around it.",
      });
    });
    if (payload) req.write(payload);
    req.end();
  });
}

/** Ask for one fill of an account's password into a named field. */
function requestFill({ account, origin, selector, purpose, opts = {} }) {
  return call("/request", {
    method: "POST",
    opts,
    body: {
      account,
      origin,
      purpose,
      reason: purpose,
      // The only effect this client can ask for. A closed set is what makes the
      // approval legible: "type the password into this field", not "have the password".
      effect: { tool: "cdp-fill", argv: [String(selector)] },
    },
  });
}

function status(id, opts = {}) {
  return call(`/request/${encodeURIComponent(id)}`, { opts });
}

/** Redeem the approved request. The caller must hand the secret straight to cdp-fill. */
function redeem({ id, origin, selector, opts = {} }) {
  return call("/redeem", {
    method: "POST",
    opts,
    body: { id, origin, effect: { tool: "cdp-fill", argv: [String(selector)] } },
  });
}

module.exports = {
  TOKEN_PATHS,
  DEFAULT_HOST,
  DEFAULT_PORT,
  tokenCandidates,
  tokenFile,
  readToken,
  requestFill,
  status,
  redeem,
};
