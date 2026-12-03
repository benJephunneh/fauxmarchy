#!/usr/bin/env node
/*
 * Synthetic control for the existing broker/client/helper path.
 *
 * This is deliberately not a new broker or a replacement vault tool. It keeps
 * the secret in this process, passes it through the existing redeem result to
 * the compiled cdp-fill helper, and prints only nonsecret assertions. It is a
 * local control when the disposable guest is unavailable; the guest trial must
 * still be run separately.
 */

const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { createBroker, guestServer } = require("../host/vault/broker.js");
const vault = require("../services/extensions/vault-client.js");
const WebSocket = require("../services/interface-service/node_modules/ws");

const SECRET = "synthetic-vault-value-20261203";
const HELPER = path.resolve(__dirname, "../services/dist/interface-service/utils/cdp-fill.js");
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "fauxmarchy-vault-e2e-"));
const tokenPath = path.join(tempDir, "vault.token");
const chromeProfile = path.join(tempDir, "chromium");
const token = "synthetic-transport-token";
fs.writeFileSync(tokenPath, token, { mode: 0o600 });

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve(server.address().port));
  });
}

function get(url) {
  return new Promise((resolve, reject) => {
    http.get(url, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    }).on("error", reject);
  });
}

function cdp(ws, method, params = {}, sessionId) {
  return new Promise((resolve, reject) => {
    const id = cdp.next++;
    const timer = setTimeout(() => reject(new Error("CDP timeout")), 10_000);
    const onMessage = (raw) => {
      let message;
      try { message = JSON.parse(raw.toString()); } catch { return; }
      if (message.id !== id) return;
      clearTimeout(timer);
      ws.off("message", onMessage);
      if (message.error) reject(new Error(message.error.message));
      else resolve(message.result);
    };
    ws.on("message", onMessage);
    ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
  });
}
cdp.next = 1;

async function waitForDebugPort() {
  for (let i = 0; i < 100; i += 1) {
    try {
      const version = JSON.parse(await get("http://127.0.0.1:9222/json/version"));
      if (version.webSocketDebuggerUrl) return version;
    } catch (_) {}
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error("Chromium CDP did not become ready");
}

async function waitForPage(origin) {
  for (let i = 0; i < 100; i += 1) {
    try {
      const pages = JSON.parse(await get("http://127.0.0.1:9222/json/list"));
      const page = pages.find((entry) => entry.type === "page" && entry.url.startsWith(origin));
      if (page) return page;
    } catch (_) {}
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error("fixture page did not appear");
}

async function main() {
  let fixture;
  let guest;
  let browser;
  try {
    fixture = http.createServer((_req, res) => {
      const body = "<!doctype html><title>synthetic vault fixture</title><input id=credential type=password>";
      res.writeHead(200, { "content-type": "text/html", "content-length": Buffer.byteLength(body) });
      res.end(body);
    });
    const fixturePort = await listen(fixture);
    const origin = `http://127.0.0.1:${fixturePort}`;

    const broker = createBroker({
      config: { accounts: { synthetic: { path: "synthetic/account", origin } }, ttlSeconds: 120 },
      readSecret: async () => SECRET,
      audit: () => {},
    });
    guest = guestServer({ broker, token, log: () => {} });
    const brokerPort = await listen(guest);

    browser = spawn("/usr/bin/chromium", [
      "--headless=new", "--no-sandbox", "--disable-gpu",
      "--remote-debugging-port=9222", "--no-first-run", "--no-default-browser-check",
      `--user-data-dir=${chromeProfile}`, `${origin}/`,
    ], { stdio: "ignore" });
    await waitForDebugPort();
    await waitForPage(origin);

    const asked = await vault.requestFill({
      account: "synthetic", origin, selector: "#credential",
      purpose: "Fill the synthetic same-operation fixture",
      opts: { host: "127.0.0.1", port: brokerPort, tokenFile: tokenPath },
    });
    assert.equal(asked.ok, true);
    const approval = broker.decide({ id: asked.data.id, approve: true, by: "synthetic-test" });
    assert.equal(approval.status, 200);
    const redeemed = await vault.redeem({
      id: asked.data.id, origin, selector: "#credential",
      opts: { host: "127.0.0.1", port: brokerPort, tokenFile: tokenPath },
    });
    assert.equal(redeemed.ok, true);

    const fill = spawn("node", [HELPER, "#credential", origin], { stdio: ["pipe", "pipe", "pipe"] });
    let fillOut = "";
    let fillErr = "";
    fill.stdout.on("data", (chunk) => { fillOut += chunk; });
    fill.stderr.on("data", (chunk) => { fillErr += chunk; });
    fill.stdin.end(redeemed.data.secret);
    const fillExit = await new Promise((resolve, reject) => {
      fill.once("error", reject);
      fill.once("close", resolve);
    });
    assert.equal(fillExit, 0, fillErr);
    assert.match(fillOut, /Typed \d+ characters into INPUT\[password\]/);

    const version = JSON.parse(await get("http://127.0.0.1:9222/json/version"));
    const page = await waitForPage(origin);
    const ws = new WebSocket(version.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => { ws.once("open", resolve); ws.once("error", reject); });
    const attached = await cdp(ws, "Target.attachToTarget", { targetId: page.id, flatten: true });
    const evaluated = await cdp(ws, "Runtime.evaluate", {
      expression: `(() => { const value = document.querySelector("#credential").value; return { exact: value === ${JSON.stringify(SECRET)}, length: value.length }; })()`,
      returnByValue: true,
    }, attached.sessionId);
    ws.close();
    const result = evaluated.result.value;
    assert.deepEqual(result, { exact: true, length: SECRET.length });
    process.stdout.write(`${JSON.stringify({
      request: "approved",
      redemption: "secret-used-once",
      helper_exit: fillExit,
      exact_destination_equality: result.exact,
      destination_length: result.length,
      model_visible_value: false,
    })}\n`);
  } finally {
    if (browser && !browser.killed) browser.kill("SIGKILL");
    if (guest) await new Promise((resolve) => guest.close(resolve));
    if (fixture) await new Promise((resolve) => fixture.close(resolve));
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  process.stderr.write(`${err.message}\n`);
  process.exitCode = 1;
});
