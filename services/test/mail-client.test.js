const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const mail = require("../extensions/mail-client");

// A key file and a fake fetch: these tests describe the requests the agent's tools
// make, not what AgentMail happens to return today.
function fixture(handler) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mail-client-"));
  const keyFile = path.join(dir, "agentmail.key");
  fs.writeFileSync(keyFile, "am_test_key\n", { mode: 0o600 });
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    const { status = 200, body = {}, headers = {} } = handler(url, init) || {};
    return {
      ok: status >= 200 && status < 300,
      status,
      headers: { get: (name) => headers[name.toLowerCase()] || null },
      text: async () => (typeof body === "string" ? body : JSON.stringify(body)),
    };
  };
  const opts = { keyFile, fetchImpl, inbox: "test@agentmail.to" };
  return { opts, calls };
}

test("mail: the key is sent as a bearer token and never queried in the URL", async () => {
  const { opts, calls } = fixture(() => ({ body: { count: 0, messages: [] } }));
  await mail.listMessages({ labels: ["unread"], limit: 5 }, opts);
  assert.equal(calls[0].init.headers.Authorization, "Bearer am_test_key");
  assert.doesNotMatch(calls[0].url, /am_test_key/);
  assert.match(calls[0].url, /\/inboxes\/test%40agentmail\.to\/messages\?/);
  assert.match(calls[0].url, /labels=unread/);
  assert.match(calls[0].url, /limit=5/);
});

test("mail: a missing key file is a sentence, not a crash", async () => {
  const r = await mail.listMessages({}, { keyFile: "/nonexistent/agentmail.key" });
  assert.equal(r.ok, false);
  assert.match(r.error, /No AgentMail credential readable at \/nonexistent\/agentmail\.key/);
});

test("mail: an empty key file is refused rather than sent", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mail-empty-"));
  const keyFile = path.join(dir, "agentmail.key");
  fs.writeFileSync(keyFile, "   \n");
  const r = await mail.listMessages({}, { keyFile });
  assert.equal(r.ok, false);
  assert.match(r.error, /is empty/);
});

test("mail: reading a message marks it read by removing the unread label", async () => {
  const { opts, calls } = fixture((url, init) =>
    init.method === "PATCH" ? { body: { message_id: "m1", labels: ["read"] } } : { body: { message_id: "m1" } });
  await mail.updateMessage("m1", { add: ["read"], remove: ["unread"] }, opts);
  const patch = calls.find((c) => c.init.method === "PATCH");
  assert.equal(JSON.parse(patch.init.body).remove_labels[0], "unread");
  assert.match(patch.url, /\/messages\/m1$/);
});

test("mail: sending posts the fields the API expects", async () => {
  const { opts, calls } = fixture(() => ({ body: { message_id: "m2", thread_id: "t2" } }));
  const res = await mail.sendMessage({ to: ["a@b.to", "c@d.to"], subject: "Hi", text: "Body" }, opts);
  assert.equal(res.data.message_id, "m2");
  const sent = JSON.parse(calls[0].init.body);
  assert.deepEqual(sent.to, ["a@b.to", "c@d.to"]);
  assert.equal(sent.subject, "Hi");
  assert.match(calls[0].url, /\/messages\/send$/);
});

test("mail: 401 says the key is revoked, 429 keeps the retry hint", async () => {
  const unauth = fixture(() => ({ status: 401, body: { message: "unauthorized" } }));
  const r1 = await mail.listMessages({}, unauth.opts);
  assert.equal(r1.ok, false);
  assert.match(r1.error, /invalid or revoked/);
  assert.match(r1.error, /do not retry with another guess/);

  const limited = fixture(() => ({ status: 429, body: {}, headers: { "retry-after": "30" } }));
  const r2 = await mail.listMessages({}, limited.opts);
  assert.match(r2.error, /HTTP 429/);
  assert.match(r2.error, /Retry-After: 30s/);
});

// The credential is on tmpfs, injected at start, so it cannot be taken by a rebake
// or found at rest in a disk image. /etc is only the transition fallback.
test("mail: the credential is looked for on tmpfs first, then /etc", () => {
  assert.deepEqual(mail.KEY_PATHS, ["/run/fauxmarchy/agentmail.key", "/etc/fauxmarchy/agentmail.key"]);
  assert.deepEqual(mail.keyCandidates({}), mail.KEY_PATHS);
});

test("mail: an explicit key path is the only one tried", () => {
  assert.deepEqual(mail.keyCandidates({ keyFile: "/custom/key" }), ["/custom/key"]);
});

test("mail: a missing credential names where it looked, not a guess", async () => {
  const r = await mail.listMessages({}, { keyFile: "/nonexistent/fauxmarchy/agentmail.key" });
  assert.equal(r.ok, false);
  assert.match(r.error, /No AgentMail credential readable at \/nonexistent/);
  assert.match(r.error, /do not try to create or guess one/);
});
