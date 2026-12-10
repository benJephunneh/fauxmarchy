#!/usr/bin/env node
// Historical human CLI, retained for subsequent hardening; not installed as a command.
/**
 * fx-vault — the human's end. Speaks to the broker's unix socket, which the guest
 * cannot open.
 *
 *   fx-vault list              what is waiting, with the reason it gave
 *   fx-vault approve <id>      allow one use
 *   fx-vault deny <id>         refuse
 *   fx-vault watch             follow new requests as they arrive
 *
 * The reason is printed before the id, because approving without reading the
 * reason is how a gate becomes a formality.
 */

const http = require("node:http");
const path = require("node:path");
const os = require("node:os");
const fs = require("node:fs");

const STATE_DIR = process.env.FX_VAULT_STATE || path.join(os.homedir(), ".local/state/fx-vault-dev");
const SOCK = process.env.FX_VAULT_SOCK || path.join(STATE_DIR, "vault.sock");

function call(method, urlPath) {
  return new Promise((resolve, reject) => {
    const req = http.request({ socketPath: SOCK, path: urlPath, method }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let body;
        try { body = JSON.parse(text); } catch { body = { raw: text }; }
        if (res.statusCode >= 400) return reject(new Error(body.error || `HTTP ${res.statusCode}`));
        resolve(body);
      });
    });
    req.on("error", (err) => reject(new Error(`${err.message} (is the broker running? socket ${SOCK})`)));
    req.end();
  });
}

function print(items) {
  if (!items.length) return console.log("Nothing waiting.");
  for (const r of items) {
    console.log(`${r.id}  ${r.account.padEnd(16)} ${String(r.state).padEnd(9)} ${r.age_seconds}s`);
    // The effect first and in full: this is what you are authorizing. The agent's
    // sentence goes underneath, where it cannot be mistaken for the decision.
    const argv = (r.effect && r.effect.argv) || [];
    console.log(`      effect: ${r.effect ? r.effect.tool : "?"} ${argv.join(" ")}`.trimEnd());
    console.log(`      origin: ${r.origin || "unbound"}   digest: ${r.short_digest || "-"}`);
    console.log(`      it says: ${r.reason}`);
  }
}

async function main(argv) {
  const [cmd, id] = argv;
  if (!cmd || cmd === "list") return print((await call("GET", "/list")).items);
  if (cmd === "pubkey") {
    // Read from the identity itself, so this works whether or not the broker is up:
    // the phone pairs with a key, not with a running service.
    const { ensureIdentity } = require("./sealed");
    const file = process.env.FX_VAULT_IDENTITY
      || require("node:path").join(require("node:os").homedir(), ".config/fx-vault-dev/broker.agekey");
    if (!require("node:fs").existsSync(file)) {
      return console.error(`No identity at ${file}. Start the broker in sealed mode once, and it will make one.`);
    }
    const { publicKey } = ensureIdentity(file);
    console.log(publicKey);
    console.error("Type that into the phone as FX_BROKER_KEY. It is a public key; it protects nothing by itself.");
    return;
  }
  if (cmd === "approve" || cmd === "deny") {
    if (!id) return console.error(`usage: fx-vault ${cmd} <id>`);
    const out = await call("POST", `/${cmd}/${id}`);
    console.log(`${out.state === "approved" ? "Approved" : "Denied"} ${out.id}`);
    if (out.grant) console.log("One use, expires in a couple of minutes. The guest redeems it itself.");
    return;
  }
  if (cmd === "watch") {
    let seen = new Set();
    for (;;) {
      try {
        const { items } = await call("GET", "/list");
        const fresh = items.filter((i) => !seen.has(i.id + i.state));
        for (const i of fresh) {
          seen.add(i.id + i.state);
          const argv = (i.effect && i.effect.argv) || [];
          console.log(`\n${i.account} asks for your password — ${i.age_seconds}s ago`);
          console.log(`  effect: ${i.effect ? i.effect.tool : "?"} ${argv.join(" ")}`.trimEnd());
          console.log(`  origin: ${i.origin || "unbound"}   digest: ${i.short_digest || "-"}`);
          console.log(`  it says: ${i.reason}`);
          console.log(`  approve: fx-vault approve ${i.id}    deny: fx-vault deny ${i.id}`);
        }
        for (const i of items) seen.add(i.id + i.state);
      } catch (err) {
        console.error(err.message);
      }
      await new Promise((r) => setTimeout(r, 2000));
    }
  }
  console.error(`unknown command: ${cmd}`);
  console.error("usage: fx-vault [list|approve <id>|deny <id>|watch|pubkey]");
  process.exit(2);
}

if (require.main === module) {
  console.error("Human approval CLI is disabled in this development baseline.");
  process.exitCode = 78;
}
