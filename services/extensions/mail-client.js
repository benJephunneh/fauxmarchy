/**
 * AgentMail over plain HTTPS, so mail does not depend on a harness login.
 *
 * The credential is read at call time from a file (owner-readable, never in the
 * environment, never in a prompt), so rotating it is `install` and nothing else.
 * Everything here returns an error result rather than throwing into the tool loop:
 * a rejected key should read as a sentence the agent can act on, not a stack trace.
 */
"use strict";

const fs = require("fs");

// Where a running guest reads the credential. /run is tmpfs: the host injects it at
// every start, so it cannot be lost by a rebake and cannot be found at rest on a
// disk image. /etc is the older location, kept as a fallback so a guest that has
// not been restarted since the change still works.
const KEY_PATHS = ["/run/fauxmarchy/agentmail.key", "/etc/fauxmarchy/agentmail.key"];
const DEFAULT_BASE = "https://api.agentmail.to/v0";
const TIMEOUT_MS = 20000;

/** Every place a credential may be, in the order it should be trusted. */
function keyCandidates(opts = {}) {
  const explicit = opts.keyFile || process.env.AGENTMAIL_KEY_FILE;
  return explicit ? [explicit] : KEY_PATHS;
}

function keyFile(opts = {}) {
  const candidates = keyCandidates(opts);
  return candidates.find((file) => {
    try { return fs.statSync(file).isFile(); } catch { return false; }
  }) || candidates[0];
}

function readKey(opts = {}) {
  const file = keyFile(opts);
  let text;
  try {
    text = fs.readFileSync(file, "utf8").trim();
  } catch (err) {
    throw new Error(
      `No AgentMail credential readable at ${file} (${err.code || err.message}). ` +
      "The operator provisions it; do not try to create or guess one.",
    );
  }
  if (!text) throw new Error(`AgentMail credential file ${file} is empty.`);
  return text;
}

function inboxId(opts = {}) {
  return opts.inbox || process.env.AGENTMAIL_INBOX || "trevithick@agentmail.to";
}

function describeFailure(status, body) {
  const detail = body && (body.message || body.name) ? `: ${body.message || body.name}` : "";
  if (status === 401 || status === 403) {
    return `AgentMail rejected the credential (HTTP ${status})${detail}. The key is invalid or revoked; the operator must issue a new one — do not retry with another guess.`;
  }
  if (status === 429) return `AgentMail is rate limiting this key (HTTP 429)${detail}. Wait and retry later.`;
  if (status === 404) return `Not found (HTTP 404)${detail}. Check the message id belongs to this inbox.`;
  return `AgentMail returned HTTP ${status}${detail}.`;
}

async function request(method, path, { body, opts = {} } = {}) {
  const fetchImpl = opts.fetchImpl || globalThis.fetch;
  const base = opts.baseUrl || process.env.AGENTMAIL_BASE_URL || DEFAULT_BASE;
  // A missing or unreadable credential is a sentence, not a stack trace: the agent
  // reading this needs to know who can fix it, not where the throw happened.
  let key;
  try {
    key = readKey(opts);
  } catch (err) {
    return { ok: false, error: err.message };
  }
  const headers = { Authorization: `Bearer ${key}` };
  if (body) headers["Content-Type"] = "application/json";

  let response;
  try {
    response = await fetchImpl(`${base}${path}`, {
      method,
      headers,
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (err) {
    return { ok: false, error: `Could not reach AgentMail: ${err.message}` };
  }

  const text = await response.text();
  let parsed = null;
  try { parsed = text ? JSON.parse(text) : null; } catch { /* non-JSON error body */ }

  if (!response.ok) {
    const hint = response.headers && response.headers.get
      ? response.headers.get("retry-after")
      : null;
    const suffix = response.status === 429 && hint ? ` Retry-After: ${hint}s.` : "";
    return { ok: false, error: describeFailure(response.status, parsed) + suffix, status: response.status };
  }
  return { ok: true, data: parsed };
}

async function listMessages({ labels = ["unread"], limit = 20, pageToken, includeSpam = false } = {}, opts = {}) {
  const query = new URLSearchParams();
  for (const label of labels) query.append("labels", label);
  query.set("limit", String(limit));
  if (includeSpam) query.set("include_spam", "true");
  if (pageToken) query.set("page_token", pageToken);
  return request("GET", `/inboxes/${encodeURIComponent(inboxId(opts))}/messages?${query}`, { opts });
}

async function getMessage(messageId, opts = {}) {
  return request("GET", `/inboxes/${encodeURIComponent(inboxId(opts))}/messages/${encodeURIComponent(messageId)}`, { opts });
}

async function updateMessage(messageId, { add = [], remove = [] } = {}, opts = {}) {
  const body = {};
  if (add.length) body.add_labels = add;
  if (remove.length) body.remove_labels = remove;
  return request("PATCH", `/inboxes/${encodeURIComponent(inboxId(opts))}/messages/${encodeURIComponent(messageId)}`, { body, opts });
}

async function sendMessage({ to, cc, subject, text, html, replyTo } = {}, opts = {}) {
  const body = {};
  if (to) body.to = to;
  if (cc) body.cc = cc;
  if (subject) body.subject = subject;
  if (text) body.text = text;
  if (html) body.html = html;
  if (replyTo) body.reply_to = replyTo;
  return request("POST", `/inboxes/${encodeURIComponent(inboxId(opts))}/messages/send`, { body, opts });
}

module.exports = {
  KEY_PATHS, keyCandidates, keyFile, readKey, inboxId, describeFailure,
  request, listMessages, getMessage, updateMessage, sendMessage,
};
