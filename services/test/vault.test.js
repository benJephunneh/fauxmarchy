const { test } = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const path = require("node:path");
const os = require("node:os");
const fs = require("node:fs");
const { createBroker, guestServer, hostServer } = require("../../host/vault/broker");

// A credential broker earns trust by refusing things. Most of these tests are
// about refusal: the wrong account, the wrong site, the second use, the grant that
// arrived too late, and the approval endpoint the guest is not allowed to reach.

const FILL = { tool: "cdp-fill", argv: ["#password"] };

function harness({ ttlSeconds = 120, secret = "correct horse", accounts } = {}) {
  let clock = 1_000_000;
  const audit = [];
  const config = {
    ttlSeconds,
    accounts: accounts || {
      pandastack: { path: "web/pandastack", site: "pandastack.io" },
      github: { path: "api/github-agent" },
    },
  };
  const broker = createBroker({
    config,
    readSecret: async (p) => {
      if (p !== "web/pandastack" && p !== "api/github-agent") throw new Error(`no entry ${p}`);
      return secret;
    },
    audit: (r) => audit.push(r),
    now: () => clock,
  });
  return { broker, audit, advance: (ms) => (clock += ms) };
}

function call(server, method, urlPath, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const addr = server.address();
    const payload = body === undefined ? null : JSON.stringify(body);
    const req = http.request(
      { host: "127.0.0.1", port: addr.port, path: urlPath, method, headers: { "content-type": "application/json", ...headers } },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let parsed; try { parsed = JSON.parse(text); } catch { parsed = { raw: text }; }
          resolve({ status: res.statusCode, body: parsed });
        });
      },
    );
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function live(server) {
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return server;
}

test("vault: an unknown account is not a prompt waiting to be approved", () => {
  const { broker } = harness();
  const out = broker.request({ account: "bank", reason: "because", effect: FILL });
  assert.equal(out.status, 404);
  assert.match(out.error, /no such account/);
});

test("vault: a request has to say why, in words", () => {
  const { broker } = harness();
  assert.equal(broker.request({ account: "pandastack", reason: "" }).status, 400);
  assert.equal(broker.request({ account: "pandastack", effect: FILL }).status, 400);
  assert.equal(broker.request({ account: "pandastack", reason: "   ", effect: FILL }).status, 400);
});

test("vault: an account bound to one site refuses to sign in anywhere else", () => {
  const { broker } = harness();
  const out = broker.request({ account: "pandastack", reason: "log in", site: "evil.example", effect: FILL });
  assert.equal(out.status, 403);
  assert.match(out.error, /bound to pandastack.io/);
});

test("vault: approval is one use, and the second call knows it", async () => {
  const { broker } = harness();
  const { id } = broker.request({ account: "pandastack", reason: "sign in", effect: FILL }).body;
  assert.equal(broker.decide({ id, approve: true }).body.state, "approved");

  const first = await broker.redeem({ id, effect: FILL });
  assert.equal(first.status, 200);
  assert.equal(first.body.secret, "correct horse");

  const second = await broker.redeem({ id, effect: FILL });
  assert.equal(second.status, 409);
  assert.match(second.error, /already used/);
});

test("vault: asking is not getting — an unapproved request redeems nothing", async () => {
  const { broker } = harness();
  const { id } = broker.request({ account: "pandastack", reason: "sign in", effect: FILL }).body;
  const out = await broker.redeem({ id, effect: FILL });
  assert.equal(out.status, 409);
  assert.match(out.error, /not approved \(pending\)/);
  assert.equal(out.body, undefined, "an error carries no secret, not an empty one");
});

test("vault: a grant the human never asked for buys nothing", async () => {
  const { broker } = harness();
  const { id } = broker.request({ account: "pandastack", reason: "sign in", effect: FILL }).body;
  const out = await broker.redeem({ id, effect: { tool: "shell", argv: ["rm", "-rf", "/"] } });
  assert.equal(out.status, 409, "a made-up grant is not an approval");
});

test("vault: denial is final for that secret", async () => {
  const { broker } = harness();
  const { id } = broker.request({ account: "pandastack", reason: "sign in", effect: FILL }).body;
  broker.decide({ id, approve: false });
  const out = await broker.redeem({ id, grant: "anything" });
  assert.equal(out.status, 403);
  assert.match(out.error, /denied/);
});

test("vault: an approval that sat too long cannot be redeemed", async () => {
  const { broker, advance } = harness({ ttlSeconds: 60 });
  const { id } = broker.request({ account: "pandastack", reason: "sign in", effect: FILL }).body;
  broker.decide({ id, approve: true });
  advance(61_000);
  const out = await broker.redeem({ id, effect: FILL });
  assert.equal(out.status, 410);
  assert.match(out.error, /approval expired/);
});

test("vault: an unanswered request expires instead of waiting forever", () => {
  const { broker, advance } = harness();
  const { id } = broker.request({ account: "pandastack", reason: "sign in", effect: FILL }).body;
  advance(301_000);
  assert.equal(broker.status({ id }).body.state, "expired");
  assert.equal(broker.decide({ id, approve: true }).status, 409);
  assert.deepEqual(broker.list().body.items, []);
});

test("vault: five identical questions become one, so a human keeps reading them", () => {
  const { broker, audit } = harness();
  const first = broker.request({ account: "pandastack", reason: "sign in", effect: FILL }).body.id;
  const second = broker.request({ account: "pandastack", reason: "sign in", effect: FILL }).body.id;
  assert.equal(broker.status({ id: first }).body.state, "superseded");
  assert.equal(broker.status({ id: second }).body.state, "pending");
  assert.equal(broker.list().body.items.length, 1);
  assert.ok(audit.some((r) => r.event === "superseded"));
});

test("vault: the guest needs the token, and gets 401 without it", async () => {
  const { broker } = harness();
  const server = await live(guestServer({ broker, token: "s3cret-token", log: () => {} }));
  try {
    assert.equal((await call(server, "POST", "/request", { account: "pandastack", reason: "x", effect: FILL })).status, 401);
    const ok = await call(server, "POST", "/request", { account: "pandastack", reason: "x", effect: FILL }, { authorization: "Bearer s3cret-token" });
    assert.equal(ok.status, 200);
    assert.match(ok.body.id, /^[a-f0-9]{12}$/);
  } finally {
    server.close();
  }
});

test("vault: the guest cannot approve, even with a valid token", async () => {
  const { broker } = harness();
  const server = await live(guestServer({ broker, token: "t", log: () => {} }));
  const auth = { authorization: "Bearer t" };
  try {
    const { id } = (await call(server, "POST", "/request", { account: "pandastack", reason: "x", effect: FILL }, auth)).body;
    // The approval lives on the unix socket. Reaching for it on the TCP listener
    // has to fail whether or not the caller is authenticated, or the separation is
    // decoration.
    assert.equal((await call(server, "POST", `/approve/${id}`, {}, auth)).status, 404);
    assert.equal((await call(server, "POST", `/deny/${id}`, {}, auth)).status, 404);
    assert.equal(broker.status({ id }).body.state, "pending");
  } finally {
    server.close();
  }
});

test("vault: the human's socket approves, and the guest redeems over TCP", async () => {
  const { broker } = harness();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fx-vault-"));
  const sock = path.join(dir, "v.sock");
  const host = hostServer({ broker, log: () => {} });
  await new Promise((r) => host.listen(sock, r));
  const guest = await live(guestServer({ broker, token: "t", log: () => {} }));
  const auth = { authorization: "Bearer t" };
  try {
    const { id } = (await call(guest, "POST", "/request", { account: "github", reason: "mint a token", effect: FILL }, auth)).body;
    assert.equal((await call(guest, "POST", "/redeem", { id, effect: FILL }, auth)).status, 409, "not before a human decides");

    const approve = await new Promise((resolve, reject) => {
      const req = http.request({ socketPath: sock, path: `/approve/${id}`, method: "POST" }, (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString() || "{}") }));
      });
      req.on("error", reject);
      req.end();
    });
    assert.equal(approve.status, 200);

    const redeemed = await call(guest, "POST", "/redeem", { id, effect: FILL }, auth);
    assert.equal(redeemed.status, 200);
    assert.equal(redeemed.body.secret, "correct horse");
  } finally {
    guest.close();
    host.close();
  }
});

test("vault: a pass entry that cannot be read fails the redeem, not the audit", async () => {
  const broker = createBroker({
    config: { ttlSeconds: 60, accounts: { broken: { path: "empty/entry" } } },
    readSecret: async () => { throw new Error("entry is empty"); },
    audit: () => {},
  });
  const { id } = broker.request({ account: "broken", reason: "test", effect: FILL }).body;
  broker.decide({ id, approve: true });
  const out = await broker.redeem({ id, effect: FILL });
  assert.equal(out.status, 500);
  assert.match(out.error, /entry is empty/);
  // Still approved: the human's decision stands, the read failed.
  assert.equal(broker.status({ id }).body.state, "approved");
});
