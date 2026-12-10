/**
 * Legacy sealed-answer framing. The phone decrypts the pass entry; the host
 * decrypts the transport envelope. Encryption does not authenticate the sender.
 *
 * In the plain flow the host unlocks GPG to read `pass` after a human approves —
 * which is two gates for one login, and the reason a cache TTL was ever on the
 * table. If the phone holds the store's key instead, the host needs no key at all:
 * the phone decrypts, seals the secret to a public key this host owns, and posts
 * the box. The relay sees ciphertext. The fingerprint on the phone is the only gate.
 *
 * age is the primitive, not something hand-rolled. X25519 + HKDF + ChaCha20-Poly1305
 * is a solved problem, and a home-made version of it would be the most embarrassing
 * file in this repository.
 *
 * The sealed plaintext is self-describing so a box cannot be spent on the wrong
 * request:
 *
 *     fauxmarchy:v1:<request id>:<nonce>:<secret>
 *
 * The broker compares both the id and the nonce against the request it is holding.
 * A box minted for one request therefore decrypts to a string it will refuse.
 */

const fs = require("node:fs");
const path = require("node:path");
const { execFile, execFileSync } = require("node:child_process");

const VERSION = "v1";

function haveAge() {
  try {
    execFileSync("age", ["--version"], { stdio: "ignore" });
    execFileSync("age-keygen", ["--version"], { stdio: "ignore" });
    return true;
  } catch (_) {
    return false;
  }
}

/** The host's own keypair. Only ever decrypts boxes addressed to it. */
function ensureIdentity(file) {
  if (!fs.existsSync(file)) {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    // age-keygen writes the identity to the file and the public key to stderr.
    execFileSync("age-keygen", ["-o", file], { stdio: ["ignore", "ignore", "pipe"] });
    fs.chmodSync(file, 0o600);
  }
  const publicKey = execFileSync("age-keygen", ["-y", file], { encoding: "utf8" }).trim();
  if (!/^age1[0-9a-z]+$/.test(publicKey)) throw new Error(`could not derive a public key from ${file}`);
  return { identity: file, publicKey };
}

function run(command, args, input, { timeout = 15_000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = require("node:child_process").spawn(command, args, { stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    let err = "";
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`${command} timed out`));
    }, timeout);
    child.stdout.on("data", (c) => (out += c));
    child.stderr.on("data", (c) => (err += c));
    child.on("error", (e) => { clearTimeout(timer); reject(e); });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) return resolve(out);
      reject(new Error((err || `${command} exited ${code}`).trim().split("\n")[0]));
    });
    child.stdin.end(input);
  });
}

/** For the phone's benefit in a notification, and for tests: seal a plaintext. */
async function sealTo(publicKey, plaintext) {
  return run("age", ["-r", publicKey, "-a"], plaintext);
}

/** Open a box this host's identity can read. Base64 in, plaintext out. */
async function unsealBase64(identityFile, blob) {
  const cleaned = String(blob || "").replace(/\s+/g, "");
  if (!cleaned || cleaned.length > 8192) throw new Error("sealed answer is missing or implausibly large");
  return run("age", ["-d", "-i", identityFile], Buffer.from(cleaned, "base64"));
}

function packSecret({ id, nonce, secret }) {
  return `fauxmarchy:${VERSION}:${id}:${nonce}:${secret}`;
}

function unpackSecret(text) {
  const m = String(text || "").match(/^fauxmarchy:v1:([a-f0-9]{6,32}):([a-f0-9]{6,32}):([\s\S]+)$/);
  if (!m) return { error: "the sealed answer is not a fauxmarchy secret" };
  return { id: m[1], nonce: m[2], secret: m[3] };
}

module.exports = { haveAge, ensureIdentity, sealTo, unsealBase64, packSecret, unpackSecret, run };
