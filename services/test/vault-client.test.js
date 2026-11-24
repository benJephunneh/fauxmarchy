const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const vault = require("../extensions/vault-client");

// The client is the only thing in the guest that touches the broker. Its job is to
// be boring: read a token from tmpfs, ask, and turn every failure into a sentence
// the agent can act on — because "could not ask" and "was refused" are different
// moves, and a stack trace says neither.

function withToken(text) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fx-vault-client-"));
  const file = path.join(dir, "vault.token");
  fs.writeFileSync(file, text, { mode: 0o600 });
  return file;
}

function stubBroker(handler) {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {};
        const out = handler({ method: req.method, url: req.url, auth: req.headers.authorization, body });
        res.writeHead(out.status || 200, { "content-type": "application/json" });
        res.end(JSON.stringify(out.body || {}));
      });
    });
    server.listen(0, "127.0.0.1", () => resolve(server));
  });
}

test("vault-client: the tmpfs path is preferred over the old /etc one", () => {
  assert.equal(vault.TOKEN_PATHS[0], "/run/fauxmarchy/vault.token");
  assert.deepEqual(vault.tokenCandidates({}), vault.TOKEN_PATHS);
  assert.deepEqual(vault.tokenCandidates({ tokenFile: "/x" }), ["/x"]);
});

test("vault-client: a missing token is a sentence, not a throw", () => {
  const out = vault.readToken({ tokenFile: "/nonexistent/vault.token" });
  assert.equal(out.ok, false);
  assert.match(out.error, /No broker credential readable at \/nonexistent\/vault.token/);
  assert.match(out.error, /do not try to create or guess one/);
});

test("vault-client: an empty token file is named as empty", () => {
  const file = withToken("\n");
  assert.match(vault.readToken({ tokenFile: file }).error, /is empty/);
});

test("vault-client: asking sends the closed effect and the purpose", async () => {
  const file = withToken("t".repeat(44));
  let seen;
  const server = await stubBroker((req) => {
    seen = req;
    return { body: { id: "abc123def456", short_digest: "ae33917807bf" } };
  });
  try {
    const out = await vault.requestFill({
      account: "pandastack", origin: "https://app.pandastack.io", selector: "input[type=password]",
      purpose: "sign in to create a test database", opts: { host: "127.0.0.1", port: server.address().port, tokenFile: file },
    });
    assert.equal(out.ok, true);
    assert.equal(seen.url, "/request");
    assert.equal(seen.auth, `Bearer ${"t".repeat(44)}`);
    assert.deepEqual(seen.body.effect, { tool: "cdp-fill", argv: ["input[type=password]"] });
    assert.equal(seen.body.origin, "https://app.pandastack.io");
    assert.equal(seen.body.purpose, "sign in to create a test database");
  } finally {
    server.close();
  }
});

test("vault-client: a denial reads as a refusal, with the broker's words", async () => {
  const file = withToken("t".repeat(44));
  const server = await stubBroker(() => ({ status: 403, body: { error: "this is not the action that was approved" } }));
  try {
    const out = await vault.redeem({ id: "abc123", selector: "#p", origin: "https://a.test", opts: { host: "127.0.0.1", port: server.address().port, tokenFile: file } });
    assert.equal(out.ok, false);
    assert.equal(out.status, 403);
    assert.match(out.error, /not the action that was approved/);
  } finally {
    server.close();
  }
});

test("vault-client: an unreachable broker says where it looked, and forbids workarounds", async () => {
  const file = withToken("t".repeat(44));
  const out = await vault.status("abc", { host: "127.0.0.1", port: 1, tokenFile: file });
  assert.equal(out.ok, false);
  assert.equal(out.status, 0);
  assert.match(out.error, /Could not reach the credential broker/);
  assert.match(out.error, /do not try to work around it/);
});

test("vault-client: the redeem body repeats the same effect it asked with", async () => {
  const file = withToken("t".repeat(44));
  let seen;
  const server = await stubBroker((req) => {
    seen = req;
    return { body: { id: "abc", secret: "s3cret" } };
  });
  try {
    const out = await vault.redeem({ id: "abc", selector: "#p", origin: "https://a.test", opts: { host: "127.0.0.1", port: server.address().port, tokenFile: file } });
    assert.equal(out.ok, true);
    assert.deepEqual(seen.body, {
      id: "abc",
      origin: "https://a.test",
      effect: { tool: "cdp-fill", argv: ["#p"] },
    });
  } finally {
    server.close();
  }
});
