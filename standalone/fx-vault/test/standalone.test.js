const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { createBroker, guestServer, start } = require("../broker");
const { createNtfyTransport } = require("../transport/ntfy");
const { ensureIdentity, packSecret, sealTo, haveAge } = require("../sealed");

const root = path.join(__dirname, "..");

test("standalone: startup and phone operation are guarded before configuration is read", () => {
  assert.throws(() => start(), /Production startup is disabled/);
  const child = spawnSync(process.execPath, [path.join(root, "broker.js")], { encoding: "utf8" });
  assert.equal(child.status, 78);
  assert.match(child.stderr, /Production startup is disabled/);
  const human = spawnSync(process.execPath, [path.join(root, "fx-vault.js"), "list"], { encoding: "utf8" });
  assert.equal(human.status, 78);
  assert.match(human.stderr, /Human approval CLI is disabled/);
  const phone = spawnSync("bash", [path.join(root, "phone/fx-approve"), "once"], { encoding: "utf8" });
  assert.equal(phone.status, 78);
  assert.match(phone.stderr, /Phone activation is disabled/);
});

test("standalone: real age envelope, in-memory relay and one synthetic TCP redemption", async (t) => {
  assert.ok(haveAge(), "age and age-keygen are required for the independent test");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "fx-vault-extracted-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const pair = ensureIdentity(path.join(tmp, "test.agekey"));
  const secret = "synthetic-" + require("node:crypto").randomBytes(20).toString("hex");
  const token = require("node:crypto").randomBytes(32).toString("hex");
  const published = [], replies = [], audit = [];
  const transport = createNtfyTransport({
    baseUrl: "https://relay.invalid", topic: "fixture", token: "fixture-token",
    publish: async (item) => published.push(item),
    poll: async () => replies.splice(0),
    log: () => {},
  });
  let notification;
  const origin = "https://example.invalid", effect = { tool: "cdp-fill", argv: ["#password"] };
  const broker = createBroker({
    config: { ttlSeconds: 120, accounts: { fixture: { path: "test/fixture", origin } } },
    sealedBox: { ...pair, required: true },
    readSecret: async () => { throw new Error("real store access forbidden"); },
    audit: (item) => audit.push(item),
    onRequest: (req) => { notification = transport.notify(req, broker); },
  });
  const server = guestServer({ broker, token, log: () => {} });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  t.after(async () => {
    server.closeAllConnections?.();
    await new Promise(resolve => server.close(resolve));
  });
  const call = async (url, body) => {
    const res = await fetch("http://127.0.0.1:" + server.address().port + url, {
      method: body === undefined ? "GET" : "POST",
      headers: { authorization: "Bearer " + token, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: res.status, body: await res.json() };
  };
  const request = await call("/request", { account: "fixture", reason: "synthetic test", origin, effect });
  assert.equal(request.status, 200);
  await notification;
  assert.equal(published.length, 1);
  const trailer = published[0].message.split("\n").find(line => line.startsWith("fx:"));
  const fields = JSON.parse(trailer.slice(3));
  const id = request.body.id, nonce = fields.nonce;
  assert.equal(fields.id, id);
  assert.equal(fields.to, pair.publicKey);
  const redeem = { id, origin, effect };
  assert.equal((await call("/redeem", redeem)).status, 409);
  assert.equal((await call("/approve/" + id, {})).status, 404);
  // The legacy protocol only proves confidentiality and frame binding, not
  // phone identity. This deliberately synthetic producer is not a phone.
  const box = Buffer.from(await sealTo(pair.publicKey, packSecret({ id, nonce, secret }))).toString("base64");
  replies.push({ at: Date.now(), text: "sealed " + id + " " + nonce + " " + box });
  await transport.tick(broker);
  assert.equal((await call("/redeem", { ...redeem, effect: { ...effect, argv: ["#other"] } })).status, 403);
  const result = await call("/redeem", redeem);
  assert.equal(result.status, 200);
  assert.ok(result.body.secret === secret, "exact synthetic delivery");
  assert.equal((await call("/redeem", redeem)).status, 409);
  assert.ok(!JSON.stringify(audit).includes(secret), "audit must not contain synthetic value");
  assert.ok(!JSON.stringify(await call("/request/" + id)).includes(secret), "status must not contain synthetic value");
});
