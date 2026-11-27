const { test } = require("node:test");
const assert = require("node:assert/strict");
const { createBroker } = require("../../host/vault/broker");
const { packSecret } = require("../../host/vault/sealed");

// Sealed answers: the phone decrypted the secret, so the host holds no store key and
// never runs `pass`. What has to be true is that a box only counts for the request it
// was minted for, that it is spent once, and that an unsealed "approve" from the
// relay cannot authorize anything.

const FAKE_KEY = "age1fakefakefakefakefakefakefakefakefakefakefakefake";

/** A stand-in for age: the box is the plaintext in base64. */
function fakeUnseal(_identity, blob) {
  if (!blob) throw new Error("no box");
  const text = Buffer.from(blob, "base64").toString("utf8");
  if (!text.startsWith("fauxmarchy:v1:")) throw new Error("not a fauxmarchy secret");
  return text;
}

function harness({ required = true, secret = "correct horse battery" } = {}) {
  const audits = [];
  const reads = [];
  const broker = createBroker({
    config: {
      ttlSeconds: 120,
      accounts: { pandastack: { path: "web/pandastack", origin: "https://app.pandastack.io" } },
    },
    readSecret: async (p) => { reads.push(p); return secret; },
    audit: (e) => audits.push(e),
    sealedBox: required ? { identity: "/dev/null", publicKey: FAKE_KEY, required: true } : null,
    unseal: fakeUnseal,
  });
  return { broker, audits, reads };
}

function ask(broker) {
  const out = broker.request({
    account: "pandastack",
    reason: "sign in to make a database",
    origin: "https://app.pandastack.io",
    effect: { tool: "cdp-fill", argv: ["input[type=password]"] },
  });
  assert.equal(out.status, 200);
  return out.body;
}

function box({ id, nonce, secret = "correct horse battery" }) {
  return Buffer.from(packSecret({ id, nonce, secret })).toString("base64");
}

test("sealed: an answer from the phone is enough, and the host never reads pass", async () => {
  const { broker, reads } = harness();
  const req = ask(broker);
  const code = broker.codeFor(req.id);

  const out = await broker.acceptAnswer({ text: `sealed ${req.id} ${code} ${box({ id: req.id, nonce: code })}`, by: "ntfy" });
  assert.equal(out.status, 200);
  assert.equal(out.body.state, "approved");

  const redeemed = await broker.redeem({
    id: req.id, origin: "https://app.pandastack.io", effect: { tool: "cdp-fill", argv: ["input[type=password]"] },
  });
  assert.equal(redeemed.status, 200);
  assert.equal(redeemed.body.secret, "correct horse battery");
  assert.deepEqual(reads, [], "the host has no key and must not try");
});

test("sealed: the secret is spent on the first redemption", async () => {
  const { broker } = harness();
  const req = ask(broker);
  const code = broker.codeFor(req.id);
  await broker.acceptAnswer({ text: `sealed ${req.id} ${code} ${box({ id: req.id, nonce: code })}` });
  const spend = { id: req.id, origin: "https://app.pandastack.io", effect: { tool: "cdp-fill", argv: ["input[type=password]"] } };
  assert.equal((await broker.redeem(spend)).status, 200);
  assert.equal((await broker.redeem(spend)).status, 409);
});

test("sealed: a box minted for another request is refused", async () => {
  const { broker, audits } = harness();
  const first = ask(broker);
  const firstCode = broker.codeFor(first.id);
  const second = ask(broker); // supersedes the first, as one live request per account
  const secondCode = broker.codeFor(second.id);

  const stale = box({ id: first.id, nonce: firstCode });
  const out = await broker.acceptAnswer({ text: `sealed ${second.id} ${secondCode} ${stale}` });
  assert.equal(out.status, 403);
  assert.match(out.error, /belongs to a different request/);
  assert.ok(audits.some((a) => a.event === "sealed_wrong_request"));
});

test("sealed: a box sealed with the wrong nonce is refused", async () => {
  const { broker } = harness();
  const req = ask(broker);
  const code = broker.codeFor(req.id);
  const wrong = box({ id: req.id, nonce: "deadbeefcafe" });
  const out = await broker.acceptAnswer({ text: `sealed ${req.id} ${code} ${wrong}` });
  assert.equal(out.status, 403);
});

test("sealed: an unsealed approve from the relay authorizes nothing", async () => {
  const { broker, audits } = harness();
  const req = ask(broker);
  const code = broker.codeFor(req.id);
  const out = await broker.acceptAnswer({ text: `approve ${req.id} ${code}`, by: "ntfy" });
  assert.equal(out.status, 403);
  assert.match(out.error, /only accepts sealed answers/);
  assert.ok(audits.some((a) => a.event === "unsealed_approve_refused"));
  assert.equal(broker.status({ id: req.id }).body.state, "pending");
});

test("sealed: deny still works unsealed, because a false denial fails closed", async () => {
  const { broker } = harness();
  const req = ask(broker);
  const code = broker.codeFor(req.id);
  const out = await broker.acceptAnswer({ text: `deny ${req.id} ${code}`, by: "ntfy" });
  assert.equal(out.status, 200);
  assert.equal(out.body.state, "denied");
});

test("sealed: the wrong code is refused before anything is unsealed", async () => {
  const { broker } = harness();
  const req = ask(broker);
  const out = await broker.acceptAnswer({ text: `sealed ${req.id} ffffffffffff ${box({ id: req.id, nonce: "ffffffffffff" })}` });
  assert.equal(out.status, 403);
  assert.match(out.error, /wrong answer code/);
});

test("sealed: a garbage box is refused without leaking why", async () => {
  const { broker } = harness();
  const req = ask(broker);
  const code = broker.codeFor(req.id);
  const out = await broker.acceptAnswer({ text: `sealed ${req.id} ${code} ${Buffer.from("hello").toString("base64")}` });
  assert.equal(out.status, 400);
  assert.match(out.error, /not a fauxmarchy secret/);
});

test("sealed: the secret never appears in status or list", async () => {
  const { broker } = harness();
  const req = ask(broker);
  const code = broker.codeFor(req.id);
  await broker.acceptAnswer({ text: `sealed ${req.id} ${code} ${box({ id: req.id, nonce: code, secret: "hunter2-very-secret" })}` });
  assert.doesNotMatch(JSON.stringify(broker.status({ id: req.id })), /hunter2/);
  assert.doesNotMatch(JSON.stringify(broker.list()), /hunter2/);
});

test("sealed: the desktop socket can still approve directly", async () => {
  const { broker } = harness();
  const req = ask(broker);
  const out = broker.decide({ id: req.id, approve: true, by: "local" });
  assert.equal(out.body.state, "approved");
  const redeemed = await broker.redeem({
    id: req.id, origin: "https://app.pandastack.io", effect: { tool: "cdp-fill", argv: ["input[type=password]"] },
  });
  assert.equal(redeemed.status, 200, "local approval falls back to pass");
});

test("plain mode is unchanged: approve over the relay still authorizes", async () => {
  const { broker } = harness({ required: false });
  const req = ask(broker);
  const code = broker.codeFor(req.id);
  const out = await broker.acceptAnswer({ text: `approve ${req.id} ${code}`, by: "ntfy" });
  assert.equal(out.status, 200);
  assert.equal(broker.acceptsSealedOnly(), false);
});

test("the host's public key is exposed for pairing, and only when sealed mode is on", () => {
  assert.equal(harness().broker.publicKey(), FAKE_KEY);
  assert.equal(harness({ required: false }).broker.publicKey(), null);
});
