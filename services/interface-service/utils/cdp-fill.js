#!/usr/bin/env node
//
// Types a credential into a page without ever printing it.
//
// Usage: echo "$secret" | node cdp-fill.js <selector> <expected-origin> [target_url]
//
// The secret arrives on stdin, is inserted with CDP Input.insertText (so it lands
// as if typed, and frameworks that listen for input events see it), and is not
// written to stdout, stderr, argv or any file. The only output is a sentence saying
// what happened.
//
// The origin is checked before anything is typed. A credential fill is for one
// origin or for nothing: a tab that has navigated to a look-alike host must not
// receive it, and no amount of approval makes that correct.
//
// Exits 0 on success, 1 on refusal or error.

const WebSocket = require("ws");
const http = require("http");

const selector = process.argv[2];
const expectedOrigin = process.argv[3];
const targetUrl = process.argv[4] || "";

if (!selector || !expectedOrigin) {
  process.stderr.write("Usage: echo <secret> | node cdp-fill.js <selector> <origin> [target_url]\n");
  process.exit(1);
}

function httpGet(url) {
  return new Promise((resolve, reject) => {
    http.get(url, (res) => {
      let data = "";
      res.on("data", (c) => (data += c));
      res.on("end", () => resolve(data));
    }).on("error", reject);
  });
}

let msgId = 1;

function cdpSend(ws, method, params, sessionId) {
  return new Promise((resolve, reject) => {
    const id = msgId++;
    const msg = { id, method, params: params || {} };
    if (sessionId) msg.sessionId = sessionId;
    const timer = setTimeout(() => reject(new Error(`CDP timeout: ${method}`)), 15000);
    function onMessage(raw) {
      let parsed;
      try { parsed = JSON.parse(raw.toString()); } catch { return; }
      if (parsed.id !== id) return;
      clearTimeout(timer);
      ws.off("message", onMessage);
      parsed.error ? reject(new Error(parsed.error.message)) : resolve(parsed.result);
    }
    ws.on("message", onMessage);
    ws.send(JSON.stringify(msg));
  });
}

function readSecret() {
  return new Promise((resolve, reject) => {
    let text = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (c) => (text += c));
    process.stdin.on("end", () => {
      const secret = text.replace(/\r?\n$/, "");
      if (!secret) return reject(new Error("no secret on stdin"));
      resolve(secret);
    });
    process.stdin.on("error", reject);
  });
}

async function main() {
  const secret = await readSecret();

  const version = JSON.parse(await httpGet("http://127.0.0.1:9222/json/version"));
  const browser = new WebSocket(version.webSocketDebuggerUrl, { maxPayload: 256 * 1024 * 1024 });
  await new Promise((res, rej) => { browser.on("open", res); browser.on("error", rej); });

  const pages = JSON.parse(await httpGet("http://127.0.0.1:9222/json/list"));
  const page = targetUrl
    ? pages.find((p) => p.type === "page" && p.url.includes(targetUrl))
    : pages.filter((p) => p.type === "page")[0];
  if (!page) throw new Error(`no browser page${targetUrl ? ` matching ${targetUrl}` : ""}`);

  // /json/list calls this field `id`; Target.getTargets calls the equivalent
  // field `targetId`. Accept both shapes so the helper works with Chromium's
  // page-list endpoint instead of sending an undefined target id.
  const targetId = page.targetId || page.id;
  if (!targetId) throw new Error("browser page has no target id");
  const { sessionId } = await cdpSend(browser, "Target.attachToTarget", { targetId, flatten: true });

  try {
    const { result } = await cdpSend(browser, "Runtime.evaluate", { expression: "location.origin", returnByValue: true }, sessionId);
    const pageOrigin = result && result.value;
    if (pageOrigin !== expectedOrigin) {
      throw new Error(`this page is ${pageOrigin}, but the approval was for ${expectedOrigin}; nothing was typed`);
    }

    const found = await cdpSend(
      browser,
      "Runtime.evaluate",
      { expression: `(() => { const el = document.querySelector(${JSON.stringify(selector)}); return el ? (el.tagName + (el.type ? "[" + el.type + "]" : "")) : null; })()`, returnByValue: true },
      sessionId,
    );
    if (!found.result || !found.result.value) {
      throw new Error(`no element matching ${selector} on ${pageOrigin}`);
    }

    await cdpSend(
      browser,
      "Runtime.evaluate",
      { expression: `(() => { const el = document.querySelector(${JSON.stringify(selector)}); el.focus(); el.select && el.select(); return true; })()`, returnByValue: true },
      sessionId,
    );
    await cdpSend(browser, "Input.insertText", { text: secret }, sessionId);
    await cdpSend(
      browser,
      "Runtime.evaluate",
      { expression: `(() => { const el = document.querySelector(${JSON.stringify(selector)}); el.dispatchEvent(new Event("input", { bubbles: true })); el.dispatchEvent(new Event("change", { bubbles: true })); return el.value.length; })()`, returnByValue: true },
      sessionId,
    );

    process.stdout.write(`Typed ${secret.length} characters into ${found.result.value} on ${pageOrigin}.\n`);
  } finally {
    await cdpSend(browser, "Target.detachFromTarget", { sessionId }).catch(() => {});
    browser.close();
  }
}

main().catch((err) => {
  // Never include the secret, and never include anything a page could echo: only
  // what the script itself knows.
  process.stderr.write(`${err.message}\n`);
  process.exit(1);
});
