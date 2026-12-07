#!/usr/bin/env node
/**
 * oc-state — the machine's own memory of what it is supposed to be.
 *
 * A guest disk is a block diff against one base image: it cannot be paired with a
 * different Omarchy, and it is gigabytes to copy. So state is recorded as intent
 * instead — what changed, to what, and why — in an append-only journal that an
 * agent can converge a fresh machine to later. Bytes that are really bytes go to
 * blobs/ by hash; everything else is text.
 *
 *   oc-state record --area mail --key address --value a@b.to --why "..." \
 *                   [--verify "cmd"] [--artifact PATH]
 *   oc-state check          # what changed since baseline that nobody recorded
 *   oc-state baseline [--force]
 *   oc-state show [--json]
 *   oc-state export > agent.state.tar.zst
 *   oc-state import < agent.state.tar.zst
 *
 * Lives at /usr/local/bin/oc-state in the guest, and is required directly by the
 * service, so the tool the agent calls and the report the UI shows cannot drift
 * apart.
 */
"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const { execFileSync, spawnSync } = require("child_process");

const STATE_DIR =
  process.env.FAUXMARCHY_STATE_DIR || path.join(os.homedir(), ".fauxmarchy");
const JOURNAL = path.join(STATE_DIR, "journal.jsonl");
const STATE_YAML = path.join(STATE_DIR, "state.yaml");
const BASELINE = path.join(STATE_DIR, "baseline.json");
const BLOBS = path.join(STATE_DIR, "blobs");
const CONFIG_DIR = path.join(os.homedir(), ".config");
const ARCHIVE_REQUIRED = ["journal.jsonl", "state.yaml", "baseline.json"];

// ─── small helpers ──────────────────────────────────────────────────────────

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
}

function sha256File(file) {
  const h = crypto.createHash("sha256");
  h.update(fs.readFileSync(file));
  return h.digest("hex");
}

function run(cmd, args) {
  try {
    return execFileSync(cmd, args, {
      encoding: "utf8",
      timeout: 20000,
      maxBuffer: 8 * 1024 * 1024,
      stdio: ["ignore", "pipe", "ignore"],
    });
  } catch {
    return "";
  }
}

function lines(text) {
  return text.split("\n").map((l) => l.trim()).filter(Boolean);
}

// ─── the journal ────────────────────────────────────────────────────────────

function append(event) {
  ensureDir(STATE_DIR);
  fs.appendFileSync(JOURNAL, JSON.stringify(event) + "\n");
  materialise();
  return event;
}

function readJournal() {
  let text = "";
  try {
    text = fs.readFileSync(JOURNAL, "utf8");
  } catch {
    return [];
  }
  const out = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line));
    } catch {
      // A truncated final line is what a kill -9 during a write looks like. One
      // unreadable event must not make the whole history unreadable.
    }
  }
  return out;
}

/** The materialised view: later events for the same area/key win, all are kept. */
function currentState(events = readJournal()) {
  const state = {};
  for (const ev of events) {
    if (!ev || !ev.area || !ev.key) continue;
    if (ev.kind === "baseline") continue;
    state[ev.area] = state[ev.area] || {};
    state[ev.area][ev.key] = {
      value: ev.value,
      why: ev.why || null,
      verify: ev.verify || null,
      artifact: ev.artifact || null,
      updated_at: ev.ts,
      writer: ev.writer || "agent",
    };
  }
  return state;
}

function yamlScalar(value) {
  if (value === null || value === undefined) return "null";
  return JSON.stringify(String(value));
}

/** state.yaml is generated for a human to read; the journal stays the truth. */
function materialise() {
  const state = currentState();
  const out = [
    "# Generated from journal.jsonl — do not edit. `oc-state show` reproduces this.",
    "# Secrets are named, never stored: an entry says that a credential must exist,",
    "# not what it is. Re-obtain it by logging in on the new machine.",
    "",
  ];
  for (const area of Object.keys(state).sort()) {
    out.push(`${area}:`);
    for (const key of Object.keys(state[area]).sort()) {
      const entry = state[area][key];
      out.push(`  ${key}:`);
      out.push(`    value: ${yamlScalar(entry.value)}`);
      if (entry.why) out.push(`    why: ${yamlScalar(entry.why)}`);
      if (entry.verify) out.push(`    verify: ${yamlScalar(entry.verify)}`);
      if (entry.artifact) out.push(`    artifact: ${yamlScalar(entry.artifact)}`);
      out.push(`    updated_at: ${yamlScalar(entry.updated_at)}`);
      out.push(`    writer: ${yamlScalar(entry.writer)}`);
    }
  }
  ensureDir(STATE_DIR);
  fs.writeFileSync(STATE_YAML, out.join("\n") + "\n");
  return STATE_YAML;
}

// ─── secrets ────────────────────────────────────────────────────────────────
// A password in the journal is a password in every backup and every diff of the
// journal, so the tool refuses rather than trusting the caller.

const SECRET_KEY = /^(password|passwd|pass|token|secret|api[_-]?key|apikey|auth|authorization|cookie|session[_-]?token|private[_-]?key)$/i;
const SECRET_VALUE = [
  /\b(?:sk|pk|am|pds|ghp|gho|xox[baprs])[-_][A-Za-z0-9_-]{16,}/,      // provider keys
  /\bAKIA[0-9A-Z]{16}\b/,                                             // AWS
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,                               // key material
  /^eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/,                       // JWT
];

function looksSecret(key, value) {
  if (SECRET_KEY.test(key)) return "the key looks like a credential";
  const text = String(value ?? "");
  for (const re of SECRET_VALUE) if (re.test(text)) return "the value looks like a credential";
  return null;
}

// ─── inventory ──────────────────────────────────────────────────────────────

const SKIP_CONFIG = new Set([
  "Cache", "Code Cache", "GPUCache", "Crashpad", "CacheStorage", "Service Worker",
  "Local Storage", "Session Storage", "logs", "log", "crashes",
]);
// Runtime files, not settings. A drift report that names the same socket every
// boot is a report nobody reads, so anything regenerated by a running daemon is
// out of scope: logs, pid files, sockets and DBus bus addresses.
const SKIP_FILE = /\.(log|pid|sock|lock|tmp)$/i;
const SKIP_PATH = [/(^|\/)ibus\/bus(\/|$)/];
const MAX_HASH_BYTES = 2 * 1024 * 1024;

function walkConfig(dir, rel, acc, depth) {
  if (depth > 6) return;
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (SKIP_CONFIG.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    const relPath = path.join(rel, entry.name);
    if (SKIP_FILE.test(entry.name)) continue;
    if (SKIP_PATH.some((re) => re.test(relPath))) continue;
    if (entry.isDirectory()) {
      walkConfig(full, relPath, acc, depth + 1);
      continue;
    }
    if (!entry.isFile()) continue; // symlinks and sockets are not content
    let stat;
    try {
      stat = fs.statSync(full);
    } catch {
      continue;
    }
    if (stat.size > MAX_HASH_BYTES) {
      acc[relPath] = `size:${stat.size}`; // too big to hash cheaply; size still moves
      continue;
    }
    try {
      acc[relPath] = sha256File(full).slice(0, 16);
    } catch {
      acc[relPath] = "unreadable";
    }
  }
}

/** packages, enabled units, and the hashes of what lives in ~/.config. */
function buildInventory(opts = {}) {
  const packages = lines(opts.packages ?? run("pacman", ["-Qqe"])).sort();
  const units = lines(
    opts.units ??
      run("systemctl", ["list-unit-files", "--type=service", "--state=enabled", "--no-legend", "--plain"]),
  )
    .map((l) => l.split(/\s+/)[0])
    .sort();
  const config = {};
  walkConfig(CONFIG_DIR, "", config, 0);
  // Paths are reported relative to the home directory, not to ~/.config: a drift
  // report is read by a person deciding what to record.
  const sorted = {};
  for (const key of Object.keys(config).sort()) sorted[`~/.config/${key}`] = config[key];
  return {
    taken_at: new Date().toISOString(),
    image: imageId(),
    packages,
    units,
    config: sorted,
  };
}

/**
 * Which image this guest is running.
 *
 * Not the app bundle: that changes on every service deploy, and a deploy is not a
 * new machine. Hashing it meant each deploy silently retook the baseline and
 * erased the drift it was supposed to report. The stamp is written by the bake,
 * from the base image's own identity, so only a bake changes it.
 */
function imageId(opts = {}) {
  const stampFile = opts.stampFile || "/etc/open-computer/image";
  try {
    const stamp = fs.readFileSync(stampFile, "utf8").trim();
    if (stamp) return stamp.split(/\s+/).slice(0, 3).join("-");
  } catch {}
  // An image built before the stamp existed: version is still better than nothing.
  try {
    const osr = fs.readFileSync("/etc/os-release", "utf8");
    const version = osr.match(/^VERSION_ID=(.*)$/m);
    const build = osr.match(/^BUILD_ID=(.*)$/m);
    return [version && version[1], build && build[1]]
      .filter(Boolean).map((v) => v.replace(/"/g, "")).join("-") || "unknown";
  } catch {
    return "unknown";
  }
}

// ─── baseline and drift ─────────────────────────────────────────────────────

function readBaseline() {
  try {
    return JSON.parse(fs.readFileSync(BASELINE, "utf8"));
  } catch {
    return null;
  }
}

/**
 * The baseline is the machine as it was born. Without it, drift detection would
 * report every package the image ships as an unrecorded change and be ignored.
 * A different image means the baseline necessarily predates it, so it is retaken
 * and the retaking is itself journalled.
 */
function ensureBaseline(force = false) {
  const existing = readBaseline();
  const stale = existing && existing.image !== imageId();
  if (existing && !force && !stale) return { baseline: existing, captured: false };

  const inventory = buildInventory();
  ensureDir(STATE_DIR);
  fs.writeFileSync(BASELINE, JSON.stringify(inventory, null, 2) + "\n");
  append({
    ts: new Date().toISOString(),
    kind: "baseline",
    writer: "system",
    area: "_baseline",
    key: "captured",
    value: inventory.image,
    why: stale
      ? "the system image changed (bake), so the old baseline no longer describes this machine"
      : force
        ? "baseline retaken on request"
        : "first run on this machine",
  });
  return { baseline: inventory, captured: true, stale: Boolean(stale) };
}

/** What is different from the baseline. Declared entries are listed separately. */
function computeDrift(baseline, now) {
  const basePkgs = new Set(baseline.packages || []);
  const nowPkgs = new Set(now.packages || []);
  const baseUnits = new Set(baseline.units || []);
  const nowUnits = new Set(now.units || []);

  const addedPackages = [...nowPkgs].filter((p) => !basePkgs.has(p)).sort();
  const removedPackages = [...basePkgs].filter((p) => !nowPkgs.has(p)).sort();
  const addedUnits = [...nowUnits].filter((u) => !baseUnits.has(u)).sort();
  const removedUnits = [...baseUnits].filter((u) => !nowUnits.has(u)).sort();

  const baseCfg = baseline.config || {};
  const nowCfg = now.config || {};
  const addedConfig = [];
  const removedConfig = [];
  const changedConfig = [];
  for (const key of Object.keys(nowCfg)) {
    if (!(key in baseCfg)) addedConfig.push(key);
    else if (baseCfg[key] !== nowCfg[key]) changedConfig.push(key);
  }
  for (const key of Object.keys(baseCfg)) if (!(key in nowCfg)) removedConfig.push(key);

  const total =
    addedPackages.length + removedPackages.length +
    addedUnits.length + removedUnits.length +
    addedConfig.length + removedConfig.length + changedConfig.length;

  return {
    count: total,
    clean: total === 0,
    packages: { added: addedPackages, removed: removedPackages },
    units: { added: addedUnits, removed: removedUnits },
    config: { added: addedConfig.sort(), removed: removedConfig.sort(), changed: changedConfig.sort() },
  };
}

function report(drift, declared) {
  if (drift.clean) return "no drift: nothing changed since the baseline";
  const out = [`${drift.count} change(s) since the baseline, not recorded in the manifest:`];
  if (drift.packages.added.length) out.push(`  packages added:   ${drift.packages.added.join(", ")}`);
  if (drift.packages.removed.length) out.push(`  packages removed: ${drift.packages.removed.join(", ")}`);
  if (drift.units.added.length) out.push(`  units enabled:    ${drift.units.added.join(", ")}`);
  if (drift.units.removed.length) out.push(`  units disabled:   ${drift.units.removed.join(", ")}`);
  for (const kind of ["added", "changed", "removed"]) {
    const list = drift.config[kind];
    if (list.length) out.push(`  config ${kind}:   ${list.slice(0, 12).join(", ")}${list.length > 12 ? ` … +${list.length - 12}` : ""}`);
  }
  const areas = Object.keys(declared);
  if (areas.length) out.push(`  manifest already describes: ${areas.join(", ")}`);
  out.push("Record what matters with `oc-state record`, or revert it.");
  return out.join("\n");
}

// ─── record ─────────────────────────────────────────────────────────────────

function record({ area, key, value, why, verify, artifact, writer = "agent" }) {
  if (!area || !key) throw new Error("record needs an area and a key");
  const secret = looksSecret(key, value);
  if (secret) {
    throw new Error(
      `refusing to record this: ${secret}. Name the credential instead ` +
      `(e.g. credentials: codex-oauth) and re-obtain it by logging in on restore.`,
    );
  }
  if (!why || !String(why).trim()) {
    // The rationale is the whole difference between this and a diff.
    throw new Error("record needs a why: a future agent restoring this must know what it was for");
  }

  let stored = null;
  if (artifact) {
    const src = artifact.replace(/^~/, os.homedir());
    if (!fs.existsSync(src)) throw new Error(`artifact not found: ${src}`);
    ensureDir(BLOBS);
    const hash = sha256File(src);
    const dest = path.join(BLOBS, hash);
    if (!fs.existsSync(dest)) fs.copyFileSync(src, dest);
    stored = `blob:sha256:${hash}`;
  }

  return append({
    ts: new Date().toISOString(),
    writer,
    area,
    key,
    value: value === undefined ? null : value,
    why,
    verify: verify || null,
    artifact: stored,
  });
}

// ─── portable state archive ─────────────────────────────────────────────────

/**
 * Archive only the portable state surface. The home volume, credentials and
 * arbitrary files under the guest are deliberately not part of this format.
 * `tar --zstd` is present in the Omarchy image and keeps the command streamable,
 * so a host can pipe the archive without staging it in the guest.
 */
function archiveMembers() {
  const members = ARCHIVE_REQUIRED.filter((name) => fs.existsSync(path.join(STATE_DIR, name)));
  if (fs.existsSync(BLOBS)) members.push("blobs");
  const missing = ARCHIVE_REQUIRED.filter((name) => !members.includes(name));
  if (missing.length) {
    throw new Error(`cannot export incomplete state (missing ${missing.join(", ")})`);
  }
  for (const name of ARCHIVE_REQUIRED) {
    if (!fs.lstatSync(path.join(STATE_DIR, name)).isFile()) {
      throw new Error(`cannot export non-file state entry: ${name}`);
    }
  }
  if (fs.existsSync(BLOBS)) {
    if (!fs.lstatSync(BLOBS).isDirectory()) throw new Error("cannot export a non-directory blobs entry");
    for (const blob of fs.readdirSync(BLOBS)) {
      if (!/^[0-9a-f]{64}$/.test(blob) || !fs.lstatSync(path.join(BLOBS, blob)).isFile()) {
        throw new Error(`cannot export an invalid blob entry: ${blob}`);
      }
    }
  }
  return members;
}

function exportState(outputFd = 1) {
  if (!fs.existsSync(STATE_DIR)) throw new Error(`state directory does not exist: ${STATE_DIR}`);
  const members = archiveMembers();
  const result = spawnSync("tar", [
    "--zstd", "--create", "--file=-", "--sort=name", "--directory", STATE_DIR, ...members,
  ], { stdio: ["ignore", outputFd, "pipe"] });
  if (result.status !== 0) {
    const detail = result.error?.message || String(result.stderr || "tar failed").trim();
    throw new Error(`could not export state: ${detail}`);
  }
}

function copyFd(inputFd, outputPath) {
  const out = fs.openSync(outputPath, "w", 0o600);
  const buffer = Buffer.allocUnsafe(64 * 1024);
  try {
    while (true) {
      const count = fs.readSync(inputFd, buffer, 0, buffer.length, null);
      if (count === 0) break;
      fs.writeSync(out, buffer, 0, count);
    }
  } finally {
    fs.closeSync(out);
  }
}

function archiveEntries(archivePath) {
  const result = spawnSync("tar", ["--zstd", "--list", "--file", archivePath], {
    encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
  });
  if (result.status !== 0) {
    const detail = result.error?.message || String(result.stderr || "tar failed").trim();
    throw new Error(`could not inspect state archive: ${detail}`);
  }
  return String(result.stdout).split("\n").map((line) => line.trim()).filter(Boolean);
}

function isAllowedArchiveEntry(entry) {
  return ARCHIVE_REQUIRED.includes(entry) || entry === "blobs" || entry === "blobs/" || /^blobs\/[0-9a-f]{64}$/.test(entry);
}

function validateExtractedState(dir) {
  const allowed = new Set(ARCHIVE_REQUIRED);
  const names = fs.readdirSync(dir);
  for (const name of names) {
    if (name === "blobs") {
      const blobs = path.join(dir, name);
      if (!fs.lstatSync(blobs).isDirectory()) throw new Error("state archive contains a non-directory blobs entry");
      for (const blob of fs.readdirSync(blobs)) {
        if (!/^[0-9a-f]{64}$/.test(blob) || !fs.lstatSync(path.join(blobs, blob)).isFile()) {
          throw new Error(`state archive contains an invalid blob entry: ${blob}`);
        }
      }
      continue;
    }
    if (!allowed.has(name) || !fs.lstatSync(path.join(dir, name)).isFile()) {
      throw new Error(`state archive contains an invalid entry: ${name}`);
    }
  }
  for (const required of ARCHIVE_REQUIRED) {
    if (!fs.existsSync(path.join(dir, required))) throw new Error(`state archive is missing ${required}`);
  }
}

function importTargetIsFresh() {
  if (!fs.existsSync(STATE_DIR)) return;
  const events = readJournal();
  if (events.some((event) => event.kind !== "baseline")) {
    throw new Error("refusing to replace a state manifest that contains recorded changes");
  }
  const entries = fs.readdirSync(STATE_DIR);
  const allowed = new Set([...ARCHIVE_REQUIRED, "blobs"]);
  for (const entry of entries) {
    if (!allowed.has(entry)) throw new Error(`refusing to replace unexpected state entry: ${entry}`);
    if (entry === "blobs") {
      if (!fs.lstatSync(path.join(STATE_DIR, entry)).isDirectory()) {
        throw new Error("refusing to replace a state manifest with a non-directory blobs entry");
      }
      if (fs.readdirSync(path.join(STATE_DIR, entry)).length > 0) {
        throw new Error("refusing to replace a state manifest that already contains artifacts");
      }
    }
  }
}

/** Materialise an archive into a fresh or baseline-only guest state directory. */
function importState(inputFd = 0) {
  importTargetIsFresh();
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "oc-state-import-"));
  const archivePath = path.join(tempRoot, "state.tar.zst");
  const extracted = path.join(tempRoot, "state");
  fs.mkdirSync(extracted, { mode: 0o700 });
  try {
    copyFd(inputFd, archivePath);
    const entries = archiveEntries(archivePath);
    if (entries.some((entry) => !isAllowedArchiveEntry(entry))) {
      throw new Error("state archive contains an unsupported or unsafe path");
    }
    const result = spawnSync("tar", [
      "--zstd", "--extract", "--file", archivePath, "--directory", extracted,
      "--no-same-owner", "--no-same-permissions", "--no-overwrite-dir",
    ], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    if (result.status !== 0) {
      const detail = result.error?.message || String(result.stderr || "tar failed").trim();
      throw new Error(`could not extract state archive: ${detail}`);
    }
    validateExtractedState(extracted);

    const previous = fs.existsSync(STATE_DIR)
      ? `${STATE_DIR}.before-import-${process.pid}`
      : null;
    if (previous) fs.renameSync(STATE_DIR, previous);
    try {
      fs.renameSync(extracted, STATE_DIR);
      // Rebuild the generated view from the journal so an archive cannot make
      // state.yaml disagree with the source of truth it carries.
      materialise();
      if (previous) fs.rmSync(previous, { recursive: true, force: true });
    } catch (error) {
      if (fs.existsSync(STATE_DIR)) fs.rmSync(STATE_DIR, { recursive: true, force: true });
      if (previous && fs.existsSync(previous)) fs.renameSync(previous, STATE_DIR);
      throw error;
    }
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
}

// ─── CLI ────────────────────────────────────────────────────────────────────

function parseArgs(argv) {
  const [, , cmd, ...rest] = argv;
  const flags = {};
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (!arg.startsWith("--")) continue;
    const name = arg.slice(2);
    const next = rest[i + 1];
    if (next === undefined || next.startsWith("--")) flags[name] = true;
    else { flags[name] = next; i++; }
  }
  return { cmd, flags };
}

function main() {
  const { cmd, flags } = parseArgs(process.argv);
  switch (cmd) {
    case "record": {
      const event = record({
        area: flags.area, key: flags.key, value: flags.value,
        why: flags.why, verify: flags.verify, artifact: flags.artifact,
        writer: flags.writer || "agent",
      });
      console.log(`recorded ${event.area}.${event.key} — ${STATE_YAML}`);
      return 0;
    }
    case "check": {
      // Deliberately does not retake a stale baseline: retaking inside a report
      // always yields "0 changes", which is exactly the drift it was asked about.
      const baseline = readBaseline() || ensureBaseline(false).baseline;
      const stale = baseline.image !== imageId();
      const drift = computeDrift(baseline, buildInventory());
      if (flags.json) console.log(JSON.stringify({ drift, stale, baseline_image: baseline.image, image: imageId(), declared: currentState() }, null, 2));
      else if (stale) {
        console.log(
          `baseline describes ${baseline.image}, this machine is ${imageId()}.\n` +
          "Retake it with `oc-state baseline` (a bake does this at startup); the diff against a\n" +
          "different image would only describe the image, not what anyone changed.",
        );
      } else console.log(report(drift, currentState()));
      return 0;
    }
    case "baseline": {
      const { captured, stale } = ensureBaseline(Boolean(flags.force));
      console.log(captured ? `baseline captured${stale ? " (image changed)" : ""}` : "baseline already current");
      return 0;
    }
    case "show": {
      const state = currentState();
      if (flags.json) console.log(JSON.stringify(state, null, 2));
      else console.log(fs.readFileSync(materialise(), "utf8"));
      return 0;
    }
    case "export": {
      exportState();
      return 0;
    }
    case "import": {
      importState();
      console.error(`imported state into ${STATE_DIR}`);
      return 0;
    }
    default:
      console.error("usage: oc-state record|check|baseline|show|export|import [--flags]");
      return 2;
  }
}

module.exports = {
  STATE_DIR, JOURNAL, STATE_YAML, BASELINE, BLOBS,
  append, readJournal, currentState, materialise,
  buildInventory, imageId, ensureBaseline, readBaseline, computeDrift, report,
  record, looksSecret, archiveMembers, exportState, archiveEntries, importState,
};

if (require.main === module) {
  try {
    process.exit(main());
  } catch (err) {
    console.error(`oc-state: ${err.message}`);
    process.exit(1);
  }
}
