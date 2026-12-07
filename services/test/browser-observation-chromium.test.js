// Real Chromium regression coverage for nested sensitive DOM traversal.
// Canary values are synthetic and are never included in assertion messages.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { SAFE_TEXT_HELPER } = require("../interface-service/utils/browser-safe-text.js");

const CHROMIUM = process.env.CHROMIUM || "/usr/bin/chromium";
const HARVEST = fs.readFileSync(
  path.join(__dirname, "../interface-service/utils/browser-harvest.js"),
  "utf8",
);

const CANARIES = [
  "DOM_CANARY_NESTED_ANCESTOR",
  "DOM_CANARY_NESTED_DESCENDANT",
  "DOM_CANARY_ASSOCIATED_LABEL",
  "DOM_CANARY_BUTTON_CHILD",
  "DOM_CANARY_LINK_CHILD",
  "DOM_CANARY_PASSWORD_VALUE",
  "DOM_CANARY_TEXTAREA_VALUE",
  "DOM_CANARY_METADATA",
  "DOM_CANARY_SELECTED_OPTION",
];

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve(server.address().port));
  });
}

function httpJson(url) {
  return new Promise((resolve, reject) => {
    http.get(url, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => { body += chunk; });
      res.on("end", () => {
        try {
          resolve(JSON.parse(body));
        } catch (error) {
          reject(error);
        }
      });
    }).on("error", reject);
  });
}

async function waitFor(read, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    try {
      return await read();
    } catch (error) {
      lastError = error;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
  throw lastError || new Error("timed out");
}

async function waitForProcessGroupExit(pid, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      process.kill(-pid, 0);
    } catch (error) {
      if (error.code === "ESRCH") return;
      throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("Chromium process group did not exit");
}

function profileProcessIds(profile) {
  let entries;
  try {
    entries = fs.readdirSync("/proc", { withFileTypes: true });
  } catch {
    return [];
  }
  const pids = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !/^\d+$/.test(entry.name)) continue;
    try {
      const command = fs.readFileSync(`/proc/${entry.name}/cmdline`, "utf8");
      if (command.includes(profile)) pids.push(Number(entry.name));
    } catch {
      // Processes can disappear between the directory scan and cmdline read.
    }
  }
  return pids;
}

async function waitForChromiumCleanup(pid, profile, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    for (const processPid of profileProcessIds(profile)) {
      if (processPid === process.pid) continue;
      try {
        process.kill(processPid, "SIGKILL");
      } catch (error) {
        if (error.code !== "ESRCH") throw error;
      }
    }

    let groupAlive = false;
    try {
      process.kill(-pid, 0);
      groupAlive = true;
    } catch (error) {
      if (error.code !== "ESRCH") throw error;
    }
    if (!groupAlive && profileProcessIds(profile).length === 0) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("Chromium processes did not release the temporary profile");
}

function cdpClient(wsUrl) {
  const socket = new globalThis.WebSocket(wsUrl);
  const pending = new Map();
  let nextId = 1;

  socket.addEventListener("message", (event) => {
    const message = JSON.parse(String(event.data));
    const resolve = pending.get(message.id);
    if (!resolve) return;
    pending.delete(message.id);
    if (message.error) resolve(Promise.reject(new Error("CDP command failed")));
    else resolve(message.result || {});
  });

  const open = new Promise((resolve, reject) => {
    socket.addEventListener("open", resolve, { once: true });
    socket.addEventListener("error", reject, { once: true });
  });

  return {
    async call(method, params = {}) {
      await open;
      const id = nextId++;
      const result = new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error("CDP command timed out"));
        }, 5000);
        pending.set(id, (value) => {
          clearTimeout(timer);
          if (value && typeof value.then === "function") value.then(resolve, reject);
          else resolve(value);
        });
      });
      socket.send(JSON.stringify({ id, method, params }));
      return result;
    },
    close() {
      socket.close();
    },
  };
}

async function evaluate(cdp, expression) {
  const result = await cdp.call("Runtime.evaluate", {
    expression,
    awaitPromise: true,
    returnByValue: true,
  });
  if (result.exceptionDetails) throw new Error("browser evaluation failed");
  return result.result?.value;
}

test("Chromium redacts nested sensitive descendants and preserves ordinary siblings", async () => {
  const html = `<!doctype html>
    <main id="main">
      <p id="nested">ordinary-before <span data-sensitive="">${CANARIES[0]}</span> ordinary-after</p>
      <p id="marked-ancestor" data-sensitive><span>${CANARIES[1]}</span></p>
      <label for="field">label-before <span data-sensitive="">${CANARIES[2]}</span> label-after</label>
      <input id="field" type="text" value="${CANARIES[5]}" />
      <button id="button"><span data-sensitive="">${CANARIES[3]}</span><span>ordinary-button</span></button>
      <button id="password-action" aria-label="Open password manager">Open password manager</button>
      <input id="marked-field" type="text" data-sensitive="" placeholder="${CANARIES[7]}" />
      <select id="marked-select" data-sensitive=""><option selected>${CANARIES[8]}</option></select>
      <a id="link" href="#"><span data-sensitive="">${CANARIES[4]}</span><span>ordinary-link</span></a>
      <textarea>${CANARIES[6]}</textarea>
      <section data-sensitive=""><p id="nested-descendant">${CANARIES[1]}</p></section>
    </main>`;
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end(html);
  });
  const pagePort = await listen(server);
  const pageUrl = `http://127.0.0.1:${pagePort}/`;
  const debugProbe = net.createServer();
  const debugPort = await listen(debugProbe);
  await new Promise((resolve) => debugProbe.close(resolve));

  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "fauxmarchy-chromium-"));
  const chromium = spawn(CHROMIUM, [
    "--headless=new",
    "--no-sandbox",
    "--disable-gpu",
    "--disable-dev-shm-usage",
    "--no-first-run",
    "--no-default-browser-check",
    "--remote-allow-origins=*",
    `--remote-debugging-port=${debugPort}`,
    `--user-data-dir=${profile}`,
    pageUrl,
  ], { detached: true, stdio: ["ignore", "ignore", "pipe"] });
  chromium.stderr.resume();
  const chromiumExit = new Promise((resolve) => chromium.once("exit", resolve));

  let cdp;
  try {
    const target = await waitFor(async () => {
      const targets = await httpJson(`http://127.0.0.1:${debugPort}/json/list`);
      const page = targets.find((item) => item.type === "page" && item.webSocketDebuggerUrl);
      if (!page) throw new Error("page target not ready");
      return page;
    });
    cdp = cdpClient(target.webSocketDebuggerUrl);
    await cdp.call("Runtime.enable");
    await cdp.call("Page.enable");
    await cdp.call("Page.navigate", { url: pageUrl });
    await waitFor(async () => {
      const ready = await evaluate(cdp, "document.readyState");
      if (ready !== "complete") throw new Error("page not loaded");
      return ready;
    });
    const location = await evaluate(cdp, "location.href");
    assert.equal(location.includes(`127.0.0.1:${pagePort}`), true, `Chromium target was not the fixture page: ${location}`);

    const harvested = JSON.parse(await evaluate(cdp, HARVEST));
    assert.equal(typeof harvested.url, "string", "Chromium harvest did not return page metadata");
    const state = [
      harvested.actions.map((item) => `${item.label} ${item.state || ""}`).join("\n"),
      harvested.texts.map((item) => item.text).join("\n"),
    ].join("\n");
    for (const canary of CANARIES) {
      assert.equal(state.includes(canary), false, "a synthetic canary reached harvest output");
    }
    const sanitizedState = CANARIES.reduce((text, canary) => text.split(canary).join("[CANARY]"), state);
    for (const ordinary of [
      "ordinary-before",
      "ordinary-after",
      "label-before",
      "label-after",
      "ordinary-button",
      "Open password manager",
      "ordinary-link",
    ]) {
      assert.equal(state.includes(ordinary), true, `ordinary sibling text was lost: ${ordinary}; state=${sanitizedState}`);
    }
    assert.equal(state.includes("[redacted sensitive text]"), true, "redaction marker was absent");
    assert.equal(state.includes("type=text filled"), true, "ordinary input metadata was lost");
    assert.equal(state.includes("type=password"), false, "fixture did not include password metadata");
    assert.equal(state.includes("Open password manager"), true, "ordinary control label was lost");

    const pageRead = await evaluate(cdp, `(function() {
      ${SAFE_TEXT_HELPER}
      return JSON.stringify({
        main: safeText(document.querySelector('#main')),
        descendant: safeText(document.querySelector('#nested-descendant')),
      });
    })()`);
    const read = JSON.parse(pageRead);
    for (const canary of CANARIES) {
      assert.equal(read.main.includes(canary), false, "a synthetic canary reached page-read output");
    }
    assert.equal(read.main.includes("ordinary-before"), true, "page-read lost ordinary prefix");
    assert.equal(read.main.includes("ordinary-after"), true, "page-read lost ordinary suffix");
    assert.equal(read.main.includes("ordinary-button"), true, "page-read lost ordinary button text");
    assert.equal(read.main.includes("Open password manager"), true, "page-read lost ordinary control label");
    assert.equal(read.descendant.includes("[redacted sensitive text]"), true, "marked ancestor was not inherited");
  } finally {
    try {
      await cdp?.call("Browser.close");
    } catch {
      // The browser may already have exited after an assertion failure.
    }
    cdp?.close();
    const chromiumPid = chromium.pid;
    if (chromiumPid && chromium.exitCode === null && chromium.signalCode === null) {
      try {
        process.kill(-chromiumPid, "SIGKILL");
      } catch (error) {
        if (error.code !== "ESRCH") throw error;
      }
    }
    await chromiumExit;
    if (chromiumPid) {
      await waitForProcessGroupExit(chromiumPid);
      await waitForChromiumCleanup(chromiumPid, profile);
    }
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(profile, {
      recursive: true,
      force: true,
      maxRetries: 120,
      retryDelay: 100,
    });
  }
});
