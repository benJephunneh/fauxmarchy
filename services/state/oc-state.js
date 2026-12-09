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
 *   oc-state recipe export > agent.recipe.tar.zst
 *   oc-state recipe install < agent.recipe.tar.zst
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
const RECIPE_FORMAT = "fauxmarchy-shareable-recipe";
const RECIPE_VERSION = 1;
const OPERATIONAL_RECIPE_VERSION = 2;
const RECIPE_FILE = "recipe.json";
const RECIPE_INSTALL_FILE = "recipe-install.json";
const RECIPE_DRAFT_FILE = "recipe-draft.json";
const RECIPE_FILE_KINDS = ["configuration", "skills", "integrations", "artifacts"];
const IMPORT_LOCK = ".oc-state-import.lock";
const TRANSACTION_PREFIX = ".oc-state-transaction-";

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

function jsonOutput(text) {
  try { return JSON.parse(text); } catch { return null; }
}

function parsePacmanInventory(text) {
  return lines(text).flatMap((line) => {
    const fields = line.split(/\s+/);
    if (fields.length < 2 || !/^[A-Za-z0-9@+_.:-]+$/.test(fields[0])) return [];
    return [{
      manager: "pacman",
      name: fields[0],
      version: fields.slice(1).join(" "),
      scope: "system",
      source: "pacman",
      verification: `pacman -Q ${fields[0]}`,
      reconstructable: true,
    }];
  });
}

function parseFlatpakInventory(text, scope) {
  return lines(text).flatMap((line) => {
    const fields = line.split("\t");
    if (fields.length < 1 || !/^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)+$/.test(fields[0])) return [];
    const [name, version = "unknown", origin = "unknown"] = fields;
    return [{
      manager: "flatpak",
      name,
      version: version || "unknown",
      scope,
      source: origin || "unknown",
      verification: `flatpak ${scope === "system" ? "--system" : "--user"} info ${name}`,
      reconstructable: Boolean(origin && origin !== "unknown"),
    }];
  });
}

function parseNpmInventory(text, scope = "home", prefix = null) {
  const parsed = jsonOutput(text);
  if (!parsed || !parsed.dependencies || typeof parsed.dependencies !== "object") return [];
  return Object.entries(parsed.dependencies).flatMap(([name, value]) => {
    const version = value && typeof value === "object" ? value.version : null;
    if (typeof version !== "string" || !version) return [];
    return [{
      manager: "npm",
      name,
      version,
      scope,
      source: "npm-registry",
      ...(prefix ? { prefix } : {}),
      verification: npmVerification(name, prefix),
      reconstructable: true,
    }];
  });
}

function npmGlobalScope() {
  const root = npmGlobalRoot();
  return root && !root.startsWith(`${os.homedir()}${path.sep}`) ? "system" : "home";
}

function npmGlobalRoot() {
  return run("npm", ["root", "--global"]).trim();
}

function npmGlobalPrefix() {
  const root = npmGlobalRoot();
  if (!root) return null;
  const resolved = path.resolve(root);
  const home = path.resolve(os.homedir());
  if (resolved !== home && !resolved.startsWith(`${home}${path.sep}`)) return null;
  const relative = path.relative(home, resolved).split(path.sep).join("/");
  for (const suffix of ["lib/node_modules", "node_modules"]) {
    if (relative === suffix) return "~/";
    if (relative.endsWith(`/${suffix}`)) return `~/${relative.slice(0, -suffix.length - 1)}`;
  }
  return null;
}

function npmRecipeArgs(dependency, args) {
  return dependency.scope === "home" && dependency.prefix
    ? ["--prefix", homeTarget(dependency.prefix), ...args]
    : args;
}

function discoverHomeExecutables(home = os.homedir()) {
  const roots = [".local/bin", ".cargo/bin", ".npm-global/bin", ".local/share/mise/shims"];
  const found = [];
  for (const relative of roots) {
    const root = path.join(home, relative);
    let entries;
    try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      if (!entry.isFile() && !entry.isSymbolicLink()) continue;
      const target = path.join("~", relative, entry.name).replaceAll(path.sep, "/");
      found.push({
        manager: "home",
        name: target,
        version: null,
        scope: "home",
        source: target,
        verification: `test -x ${target}`,
        reconstructable: false,
        reason: "a home-local executable was discovered without a portable source or installer",
      });
    }
  }
  return found.sort((a, b) => a.name.localeCompare(b.name));
}

function discoverSoftware(opts = {}) {
  const pacmanText = opts.pacman ?? run("pacman", ["-Q"]);
  const pacman = Array.isArray(opts.software)
    ? opts.software.filter((item) => item && typeof item === "object")
    : parsePacmanInventory(pacmanText);
  const flatpak = opts.flatpak !== undefined
    ? parseFlatpakInventory(opts.flatpak, "user")
    : [
      ...parseFlatpakInventory(run("flatpak", ["--user", "list", "--columns=application,version,origin"]), "user"),
      ...parseFlatpakInventory(run("flatpak", ["--system", "list", "--columns=application,version,origin"]), "system"),
    ];
  const npmScope = opts.npmScope || (opts.npm !== undefined ? "home" : npmGlobalScope());
  const npmPrefix = opts.npmPrefix !== undefined ? opts.npmPrefix : (opts.npm !== undefined ? null : npmGlobalPrefix());
  const npm = opts.npm !== undefined
    ? parseNpmInventory(opts.npm, npmScope, npmPrefix)
    : parseNpmInventory(run("npm", ["list", "--global", "--depth=0", "--json"]), npmScope, npmPrefix);
  const local = opts.homeExecutables !== undefined ? opts.homeExecutables : discoverHomeExecutables();
  const byIdentity = new Map();
  for (const item of [...pacman, ...flatpak, ...npm, ...local]) {
    const identity = `${item.manager}:${item.name}:${item.scope || "unknown"}`;
    byIdentity.set(identity, item);
  }
  return [...byIdentity.values()].sort((a, b) => `${a.manager}:${a.name}`.localeCompare(`${b.manager}:${b.name}`));
}

function softwareScope(manager, scope) {
  if (scope) return scope;
  if (manager === "pacman") return "system";
  if (manager === "flatpak") return "user";
  if (manager === "npm" || manager === "home") return "home";
  return "unknown";
}

function softwareIdentity(item) {
  return `${item.manager}:${item.name}:${softwareScope(item.manager, item.scope)}`;
}

function softwareKey(manager, name, scope = null) {
  const safeName = name.replaceAll(/[^A-Za-z0-9@+_.:-]/g, "-");
  const effectiveScope = softwareScope(manager, scope);
  return `${manager}:${safeName}:${effectiveScope}:${crypto.createHash("sha256").update(name).digest("hex").slice(0, 12)}`;
}

function legacySoftwareKey(manager, name) {
  const safeName = name.replaceAll(/[^A-Za-z0-9@+_.:-]/g, "-");
  return `${manager}:${safeName}:${crypto.createHash("sha256").update(name).digest("hex").slice(0, 12)}`;
}

function softwareStateEntry(state, manager, name, scope = null) {
  const scopedKey = softwareKey(manager, name, scope);
  if (state.software?.[scopedKey]) return { key: scopedKey, entry: state.software[scopedKey] };
  const legacyKey = legacySoftwareKey(manager, name);
  const legacy = state.software?.[legacyKey];
  if (legacy && softwareScope(manager, legacy.value?.scope) === softwareScope(manager, scope)) {
    return { key: legacyKey, entry: legacy };
  }
  return null;
}

// ─── the journal ────────────────────────────────────────────────────────────

function appendUnlocked(event) {
  ensureDir(STATE_DIR);
  fs.appendFileSync(JOURNAL, JSON.stringify(event) + "\n");
  materialise();
  return event;
}

function append(event) {
  return withJournalLock(() => appendUnlocked(event));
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
    if (ev.kind === "remove") {
      if (state[ev.area]) {
        delete state[ev.area][ev.key];
        if (!Object.keys(state[ev.area]).length) delete state[ev.area];
      }
      continue;
    }
    state[ev.area] = state[ev.area] || {};
    state[ev.area][ev.key] = {
      value: ev.value,
      why: ev.why || null,
      verify: ev.verify || null,
      artifact: ev.artifact || null,
      shareable: ev.shareable === true,
      recipe_id: ev.recipe_id || null,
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
function renderStateYaml(events = readJournal()) {
  const state = currentState(events);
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
  return out.join("\n") + "\n";
}

function materialise(events = readJournal()) {
  ensureDir(STATE_DIR);
  fs.writeFileSync(STATE_YAML, renderStateYaml(events));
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

function containsSecret(value, key = "value") {
  if (typeof value === "string") return looksSecret(key, value) || SECRET_VALUE.some((re) => re.test(value));
  if (Array.isArray(value)) return value.some((item) => containsSecret(item, key));
  if (value && typeof value === "object") {
    return Object.entries(value).some(([childKey, childValue]) =>
      Boolean(looksSecret(childKey, childValue) || containsSecret(childValue, childKey)),
    );
  }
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

/** packages, enabled units, config hashes, and discoverable guest software. */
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
    software: discoverSoftware(opts),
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

  const softwareBaselineAvailable = Array.isArray(baseline.software);
  const legacyPacmanBaseline = softwareBaselineAvailable ? [] : (baseline.packages || []).map((name) => ({
    manager: "pacman", name, version: null, scope: "system", source: "pacman", reconstructable: true,
  }));
  const baseSoftware = new Map([...(baseline.software || []), ...legacyPacmanBaseline].map((item) => [softwareIdentity(item), item]));
  // Older baselines contain the explicit pacman set from `pacman -Qqe`, while
  // the richer inventory records every installed package from `pacman -Q`.
  // Compare like with like during that migration so dependencies from the base
  // image are not misreported as newly developed capabilities.
  const comparableSoftware = softwareBaselineAvailable
    ? (now.software || [])
    : (now.software || []).filter((item) => item.manager !== "pacman" || nowPkgs.has(item.name));
  const nowSoftware = new Map(comparableSoftware.map((item) => [softwareIdentity(item), item]));
  const addedSoftware = [];
  const removedSoftware = [];
  const changedSoftware = [];
  for (const [identity, item] of nowSoftware) {
    if (!baseSoftware.has(identity)) addedSoftware.push(item);
    else if (softwareBaselineAvailable && JSON.stringify(baseSoftware.get(identity)) !== JSON.stringify(item)) changedSoftware.push(item);
  }
  for (const [identity, item] of baseSoftware) if (!nowSoftware.has(identity)) removedSoftware.push(item);
  const sortSoftware = (items) => items.sort((a, b) => softwareIdentity(a).localeCompare(softwareIdentity(b)));
  sortSoftware(addedSoftware);
  sortSoftware(removedSoftware);
  sortSoftware(changedSoftware);

  const total =
    addedPackages.length + removedPackages.length +
    addedUnits.length + removedUnits.length +
    addedConfig.length + removedConfig.length + changedConfig.length +
    addedSoftware.filter((item) => item.manager !== "pacman").length +
    removedSoftware.filter((item) => item.manager !== "pacman").length +
    changedSoftware.length;

  return {
    count: total,
    clean: total === 0,
    software_baseline: softwareBaselineAvailable,
    packages: { added: addedPackages, removed: removedPackages },
    software: { added: addedSoftware, removed: removedSoftware, changed: changedSoftware },
    units: { added: addedUnits, removed: removedUnits },
    config: { added: addedConfig.sort(), removed: removedConfig.sort(), changed: changedConfig.sort() },
  };
}

function report(drift, declared) {
  if (drift.clean) return "no drift: nothing changed since the baseline";
  const out = [`${drift.count} change(s) since the baseline, not recorded in the manifest:`];
  if (drift.packages.added.length) out.push(`  packages added:   ${drift.packages.added.join(", ")}`);
  if (drift.packages.removed.length) out.push(`  packages removed: ${drift.packages.removed.join(", ")}`);
  const addedSoftware = drift.software.added.filter((item) => item.manager !== "pacman");
  const removedSoftware = drift.software.removed.filter((item) => item.manager !== "pacman");
  if (addedSoftware.length) out.push(`  software added:   ${addedSoftware.map((item) => `${softwareIdentity(item)}@${item.version || "unknown"}`).join(", ")}`);
  if (removedSoftware.length) out.push(`  software removed: ${removedSoftware.map((item) => softwareIdentity(item)).join(", ")}`);
  if (drift.software.changed.length) out.push(`  software changed: ${drift.software.changed.map((item) => `${softwareIdentity(item)}@${item.version || "unknown"}`).join(", ")}`);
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

function record({ area, key, value, why, verify, artifact, writer = "agent", shareable = false, recipe_id = null, kind = "record" }) {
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

  return withJournalLock(() => {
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

    return appendUnlocked({
      ts: new Date().toISOString(),
      writer,
      ...(kind === "remove" ? { kind: "remove" } : {}),
      area,
      key,
      value: value === undefined ? null : value,
      why,
      verify: verify || null,
      artifact: stored,
      shareable: shareable === true,
      recipe_id: shareable === true ? recipe_id || (readRecipeDraft()?.id || "default") : null,
    });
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
  if (fs.existsSync(path.join(STATE_DIR, RECIPE_INSTALL_FILE))) members.push(RECIPE_INSTALL_FILE);
  if (fs.existsSync(path.join(STATE_DIR, RECIPE_DRAFT_FILE))) members.push(RECIPE_DRAFT_FILE);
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
      if (sha256File(path.join(BLOBS, blob)) !== blob) {
        throw new Error(`cannot export a blob whose digest does not match its name: ${blob}`);
      }
    }
  }
  validateStateFiles(STATE_DIR);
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
  return ARCHIVE_REQUIRED.includes(entry) || entry === RECIPE_INSTALL_FILE || entry === RECIPE_DRAFT_FILE || entry === "blobs" || entry === "blobs/" || /^blobs\/[0-9a-f]{64}$/.test(entry);
}

function readStrictJournal(file) {
  const out = [];
  for (const [index, line] of fs.readFileSync(file, "utf8").split("\n").entries()) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line));
    } catch {
      throw new Error(`state journal contains invalid JSON on line ${index + 1}`);
    }
  }
  return out;
}

function validateStateFiles(dir) {
  const journal = path.join(dir, "journal.jsonl");
  const stateYaml = path.join(dir, "state.yaml");
  const baseline = path.join(dir, "baseline.json");
  const events = readStrictJournal(journal);
  let baselineValue;
  try {
    baselineValue = JSON.parse(fs.readFileSync(baseline, "utf8"));
  } catch {
    throw new Error("state baseline.json is not valid JSON");
  }
  if (!baselineValue || typeof baselineValue !== "object") throw new Error("state baseline.json must be an object");
  const expected = renderStateYaml(events);
  const actual = fs.readFileSync(stateYaml, "utf8");
  if (actual !== expected) throw new Error("state.yaml does not match journal.jsonl");

  const referenced = new Set();
  for (const event of events) {
    if (event.artifact === null || event.artifact === undefined) continue;
    const match = /^blob:sha256:([0-9a-f]{64})$/.exec(event.artifact);
    if (!match) throw new Error(`state journal contains an invalid artifact reference: ${event.artifact}`);
    referenced.add(match[1]);
  }
  for (const hash of referenced) {
    const file = path.join(dir, "blobs", hash);
    if (!fs.existsSync(file) || !fs.lstatSync(file).isFile()) {
      throw new Error(`state journal references missing blob: ${hash}`);
    }
    if (sha256File(file) !== hash) throw new Error(`state blob digest does not match its name: ${hash}`);
  }
}

function validateExtractedState(dir) {
  const allowed = new Set(ARCHIVE_REQUIRED);
  allowed.add(RECIPE_INSTALL_FILE);
  allowed.add(RECIPE_DRAFT_FILE);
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
  validateStateFiles(dir);
}

function importTargetIsFresh() {
  if (!fs.existsSync(STATE_DIR)) return;
  if (fs.existsSync(path.join(STATE_DIR, RECIPE_INSTALL_FILE))) {
    throw new Error("refusing to replace a state manifest that contains an installed recipe");
  }
  const events = readJournal();
  if (events.some((event) => event.kind !== "baseline")) {
    throw new Error("refusing to replace a state manifest that contains recorded changes");
  }
  const entries = fs.readdirSync(STATE_DIR);
  const allowed = new Set([...ARCHIVE_REQUIRED, RECIPE_INSTALL_FILE, RECIPE_DRAFT_FILE, "blobs"]);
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

function stateParent() {
  const parent = path.dirname(STATE_DIR);
  ensureDir(parent);
  return parent;
}

function importLockPath() {
  return path.join(stateParent(), IMPORT_LOCK);
}

function safeTransactionPath(candidate, prefix) {
  const parent = stateParent();
  return candidate && path.dirname(candidate) === parent && path.basename(candidate).startsWith(prefix)
    ? candidate
    : null;
}

function recoverTransactions() {
  const parent = stateParent();
  for (const name of fs.readdirSync(parent)) {
    if (!name.startsWith(TRANSACTION_PREFIX)) continue;
    const markerPath = path.join(parent, name);
    let marker;
    try {
      marker = JSON.parse(fs.readFileSync(markerPath, "utf8"));
    } catch {
      throw new Error(`cannot recover interrupted state import: invalid transaction marker ${name}`);
    }
    if (marker.stateDir !== STATE_DIR) continue;
    const previous = safeTransactionPath(marker.previous, `${path.basename(STATE_DIR)}.before-import-`);
    const stage = safeTransactionPath(marker.stage, ".oc-state-stage-");
    if (marker.phase === "prepared") {
      if (stage && fs.existsSync(stage)) fs.rmSync(stage, { recursive: true, force: true });
      // A process can die after renaming the live state directory but before
      // recording the `old-moved` phase. The marker still says `prepared`, so
      // restore the known-good directory before removing the marker.
      if (previous && fs.existsSync(previous) && !fs.existsSync(STATE_DIR)) {
        fs.renameSync(previous, STATE_DIR);
      }
      if (previous && fs.existsSync(previous) && fs.existsSync(STATE_DIR)) {
        fs.rmSync(previous, { recursive: true, force: true });
      }
    } else if (marker.phase === "old-moved") {
      if (!previous || !fs.existsSync(previous)) throw new Error(`cannot recover interrupted state import: missing backup for ${name}`);
      if (fs.existsSync(STATE_DIR)) fs.rmSync(STATE_DIR, { recursive: true, force: true });
      fs.renameSync(previous, STATE_DIR);
      if (stage && fs.existsSync(stage)) fs.rmSync(stage, { recursive: true, force: true });
    } else if (marker.phase === "new-installed") {
      if (previous && fs.existsSync(previous)) fs.rmSync(previous, { recursive: true, force: true });
      if (stage && fs.existsSync(stage)) fs.rmSync(stage, { recursive: true, force: true });
    } else {
      throw new Error(`cannot recover interrupted state import: unknown phase in ${name}`);
    }
    fs.rmSync(markerPath, { force: true });
  }
}

function acquireStateLock() {
  const lock = importLockPath();
  try {
    const fd = fs.openSync(lock, "wx", 0o600);
    fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, started_at: new Date().toISOString() }));
    return () => {
      try { fs.closeSync(fd); } catch {}
      try { fs.unlinkSync(lock); } catch {}
    };
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    let owner = null;
    try { owner = JSON.parse(fs.readFileSync(lock, "utf8")); } catch {}
    if (owner?.pid && owner.pid !== process.pid) {
      try {
        process.kill(owner.pid, 0);
        throw new Error("another state import is in progress; existing state was left untouched");
      } catch (probe) {
        if (probe.code !== "ESRCH") throw probe;
        fs.unlinkSync(lock);
        return acquireStateLock();
      }
    }
    throw new Error("another state import is in progress; existing state was left untouched");
  }
}

function withStateLock(fn) {
  const release = acquireStateLock();
  try {
    recoverTransactions();
    return fn();
  } finally {
    release();
  }
}

// Imports deliberately fail fast when another import owns the lock: replacing a
// directory underneath an unknown writer would be unsafe. Ordinary journal
// writers can wait, however; rejecting a record merely because another record is
// materialising would turn safe serialization into lost user intent.
function withJournalLock(fn) {
  for (let attempt = 0; attempt < 120; attempt += 1) {
    try {
      return withStateLock(fn);
    } catch (error) {
      if (!String(error?.message || error).includes("another state import is in progress")) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
    }
  }
  throw new Error("timed out waiting for the state journal writer lock");
}

function commitStateDirectory(stage) {
  const parent = stateParent();
  const suffix = `${process.pid}-${crypto.randomBytes(6).toString("hex")}`;
  const previous = fs.existsSync(STATE_DIR)
    ? path.join(parent, `${path.basename(STATE_DIR)}.before-import-${suffix}`)
    : null;
  const markerPath = path.join(parent, `${TRANSACTION_PREFIX}${suffix}.json`);
  const marker = { stateDir: STATE_DIR, stage, previous, phase: "prepared" };
  fs.writeFileSync(markerPath, JSON.stringify(marker) + "\n", { mode: 0o600 });
  try {
    if (process.env.FAUXMARCHY_TEST_FAIL_COMMIT_PHASE === "prepared") {
      throw new Error("test failure at state replacement boundary: prepared");
    }
    if (previous) {
      fs.renameSync(STATE_DIR, previous);
      if (process.env.FAUXMARCHY_TEST_FAIL_COMMIT_PHASE === "old-moved-before-marker") {
        throw new Error("test failure at state replacement boundary: old-moved-before-marker");
      }
      marker.phase = "old-moved";
      fs.writeFileSync(markerPath, JSON.stringify(marker) + "\n", { mode: 0o600 });
      if (process.env.FAUXMARCHY_TEST_FAIL_COMMIT_PHASE === "old-moved") {
        throw new Error("test failure at state replacement boundary: old-moved");
      }
    }
    fs.renameSync(stage, STATE_DIR);
    marker.phase = "new-installed";
    fs.writeFileSync(markerPath, JSON.stringify(marker) + "\n", { mode: 0o600 });
    if (process.env.FAUXMARCHY_TEST_FAIL_COMMIT_PHASE === "new-installed") {
      throw new Error("test failure at state replacement boundary: new-installed");
    }
    if (previous && fs.existsSync(previous)) fs.rmSync(previous, { recursive: true, force: true });
    fs.rmSync(markerPath, { force: true });
  } catch (error) {
    // The marker and backup remain if recovery itself cannot finish. Never
    // remove the only known-good state merely because an import failed.
    if (error && typeof error === "object") error.stateInstalled = marker.phase === "new-installed";
    throw error;
  }
}

/** Materialise an archive into a fresh or baseline-only guest state directory. */
function importState(inputFd = 0) {
  return withStateLock(() => {
    importTargetIsFresh();
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "oc-state-import-"));
    const archivePath = path.join(tempRoot, "state.tar.zst");
    const stage = fs.mkdtempSync(path.join(stateParent(), ".oc-state-stage-"));
    try {
      copyFd(inputFd, archivePath);
      const entries = archiveEntries(archivePath);
      if (entries.some((entry) => !isAllowedArchiveEntry(entry))) {
        throw new Error("state archive contains an unsupported or unsafe path");
      }
      const result = spawnSync("tar", [
        "--zstd", "--extract", "--file", archivePath, "--directory", stage,
        "--no-same-owner", "--no-same-permissions", "--no-overwrite-dir",
      ], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
      if (result.status !== 0) {
        const detail = result.error?.message || String(result.stderr || "tar failed").trim();
        throw new Error(`could not extract state archive: ${detail}`);
      }
      validateExtractedState(stage);
      commitStateDirectory(stage);
    } finally {
      if (fs.existsSync(stage)) fs.rmSync(stage, { recursive: true, force: true });
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });
}

// ─── shareable recipes ──────────────────────────────────────────────────────

// A recipe is intentionally a different format from a private state archive.
// It contains only entries explicitly marked shareable and the blobs those
// entries reference. Journal history, baseline inventory, timestamps, writers,
// and all unmarked personal state stay out of the export.

function readRecipeDraft() {
  const file = path.join(STATE_DIR, RECIPE_DRAFT_FILE);
  if (!fs.existsSync(file)) return null;
  try {
    const draft = JSON.parse(fs.readFileSync(file, "utf8"));
    if (draft && typeof draft.id === "string" && typeof draft.name === "string") return draft;
  } catch {}
  throw new Error("recipe draft metadata is not valid JSON");
}

function deterministicRecipeId() {
  return `agent.${crypto.createHash("sha256").update(`${os.hostname()}:${os.homedir()}`).digest("hex").slice(0, 20)}`;
}

function recipeIdentity() {
  if (process.env.FAUXMARCHY_RECIPE_ID) return process.env.FAUXMARCHY_RECIPE_ID;
  const installed = recipeInstallMetadata();
  if (installed?.id) return installed.id;
  return readRecipeDraft()?.id || "default";
}

function recipeName() {
  if (process.env.FAUXMARCHY_RECIPE_NAME) return process.env.FAUXMARCHY_RECIPE_NAME;
  const installed = recipeInstallMetadata();
  if (installed?.name) return installed.name;
  return readRecipeDraft()?.name || "shareable-agent-recipe";
}

function ensureRecipeDraft(name = null) {
  const installed = recipeInstallMetadata();
  const current = readRecipeDraft();
  if (installed?.id && (!current || current.id !== installed.id)) {
    // An operational install already owns this guest.  New selections must
    // extend that recipe rather than acquiring a fresh host-derived identity.
    return {
      format: "fauxmarchy-recipe-draft",
      version: 1,
      id: installed.id,
      name: installed.name || name || "shareable-agent-recipe",
    };
  }
  if (current) {
    if (name && current.name !== name) {
      if (current.name !== "shareable-agent-recipe") throw new Error(`recipe draft already belongs to '${current.name}'; choose a new agent recipe name`);
      current.name = name;
      fs.writeFileSync(path.join(STATE_DIR, RECIPE_DRAFT_FILE), JSON.stringify(current, null, 2) + "\n", { mode: 0o600 });
    }
    return current;
  }
  const draft = {
    format: "fauxmarchy-recipe-draft",
    version: 1,
    id: process.env.FAUXMARCHY_RECIPE_ID || deterministicRecipeId(),
    name: process.env.FAUXMARCHY_RECIPE_NAME || name || "shareable-agent-recipe",
    created_at: new Date().toISOString(),
  };
  ensureDir(STATE_DIR);
  fs.writeFileSync(path.join(STATE_DIR, RECIPE_DRAFT_FILE), JSON.stringify(draft, null, 2) + "\n", { mode: 0o600 });
  return draft;
}

function recipeEntry(entry, area, key) {
  return {
    area,
    key,
    value: entry.value,
    why: entry.why,
    verify: entry.verify,
    artifact: entry.artifact,
  };
}

function recipeEntries(events = readJournal()) {
  const state = currentState(events);
  const entries = [];
  for (const area of Object.keys(state).sort()) {
    for (const key of Object.keys(state[area]).sort()) {
      const entry = state[area][key];
      if (entry.shareable !== true) continue;
      entries.push(recipeEntry(entry, area, key));
    }
  }
  return entries;
}

function belongsToRecipe(entry, id) {
  return entry && entry.shareable === true && (
    entry.recipe_id === id ||
    entry.recipe_id === null ||
    (id !== "default" && entry.recipe_id === "default")
  );
}

function selectedRecipeEntries(events = readJournal(), id = recipeIdentity()) {
  return recipeEntries(events).filter((entry) => {
    const current = currentState(events)[entry.area]?.[entry.key];
    return current && belongsToRecipe(current, id);
  });
}

function recipeFileSelections(events = readJournal(), id = recipeIdentity()) {
  const state = currentState(events);
  return Object.values(state.recipe_files || {})
    .filter((entry) => belongsToRecipe(entry, id))
    .map((entry) => ({ ...(entry.value || {}), verify: entry.verify || null }))
    .filter((file) => file && typeof file === "object");
}

function recipeDiscovery(manifestId = recipeIdentity(), providedInventory = null) {
  const baseline = readBaseline();
  const inventory = providedInventory || buildInventory();
  const drift = baseline ? computeDrift(baseline, inventory) : null;
  const selected = new Set(
    Object.values(currentState().software || {})
      .filter((entry) => belongsToRecipe(entry, manifestId))
      .map((entry) => {
        const value = entry.value || {};
        return `${value.manager}:${value.name}:${value.scope || "unknown"}`;
      }),
  );
  const changedSoftware = drift
    ? [...(drift.software.added || []), ...(drift.software.changed || [])]
    : inventory.software || [];
  const unknownLegacySoftware = drift?.software_baseline === false
    ? (inventory.software || []).filter((item) => item.manager !== "pacman")
    : [];
  const candidates = new Map([...changedSoftware, ...unknownLegacySoftware].map((item) => [softwareIdentity(item), item]));
  const discovered = [...candidates.values()].filter((item) => !selected.has(softwareIdentity(item)));
  const unresolved = discovered.map((item) => ({
    kind: "software",
    identity: softwareIdentity(item),
    version: item.version,
    scope: item.scope,
    source: item.source,
    reconstructable: item.reconstructable !== false,
    reason: item.reconstructable === false
      ? item.reason || "no supported reconstruction mechanism was discovered"
      : "discovered capability is not selected for sharing",
  }));
  if (drift) {
    for (const item of drift.software.removed || []) unresolved.push({
      kind: "software",
      identity: softwareIdentity(item),
      reason: "software was removed since the baseline; exports never perform destructive package removal",
    });
    const selectedFiles = new Set(recipeFileSelections(readJournal(), manifestId).map((file) => file.target));
    for (const target of [...(drift.config.added || []), ...(drift.config.changed || [])]) {
      if (!selectedFiles.has(target)) unresolved.push({ kind: "file", identity: target, reason: "configuration drift was discovered but not deliberately selected for sharing" });
    }
  }
  for (const entry of selectedRecipeEntries(readJournal(), manifestId)) {
    if (!entry.verify) unresolved.push({ kind: "entry", identity: `${entry.area}.${entry.key}`, reason: "selected capability has no verification method" });
  }
  return { inventory, drift, discovered, unresolved };
}

function recipeDependencyKey(dependency) {
  return softwareIdentity(dependency);
}

function findInstalledSoftware(inventory, dependency) {
  const scope = softwareScope(dependency.manager, dependency.scope);
  return inventory.find((item) => item.manager === dependency.manager && item.name === dependency.name && item.scope === scope) || null;
}

function latestSoftwareEvents(events) {
  const latest = new Map();
  const keyIdentities = new Map();
  for (const event of events) {
    if (event?.area !== "software") continue;
    const identity = event.value?.manager && event.value?.name
      ? softwareIdentity(event.value)
      : keyIdentities.get(event.key) || event.key;
    if (event.value?.manager && event.value?.name) keyIdentities.set(event.key, identity);
    if (identity) latest.set(identity, event);
  }
  return latest;
}

function softwareVerificationFor(candidate, actual) {
  const recorded = candidate.verify || candidate.verification || null;
  const generated = softwareVerification(candidate);
  const custom = recorded && recorded !== generated ? recorded : null;
  return custom || softwareVerification(actual) || recorded;
}

function reconcileRecipeDependencies(identity, installed, events = readJournal()) {
  const state = currentState(events);
  const selected = Object.values(state.software || {})
    .filter((entry) => belongsToRecipe(entry, identity))
    .map((entry) => ({ ...(entry.value || {}), verify: entry.verify || entry.value?.verification }))
    .filter((value) => value && typeof value === "object");
  const previous = (installed?.dependencies || [])
    .filter((dependency) => dependency && dependency.manager && dependency.name)
    .map((dependency) => ({
      ...dependency,
      version: dependency.version || dependency.resolved_version,
    }))
    .filter((dependency) => dependency.version);
  const candidates = new Map();
  for (const dependency of selected) candidates.set(recipeDependencyKey(dependency), dependency);
  for (const dependency of previous) {
    if (!candidates.has(recipeDependencyKey(dependency))) candidates.set(recipeDependencyKey(dependency), dependency);
  }
  const removed = new Set([...latestSoftwareEvents(events).entries()
    .filter(([, event]) => event.kind === "remove")
    .map(([softwareIdentityKey]) => softwareIdentityKey)]);
  const inventory = discoverSoftware();
  const dependencies = [];
  const unresolved = [];
  for (const candidate of candidates.values()) {
    if (removed.has(softwareIdentity(candidate))) continue;
    const actual = findInstalledSoftware(inventory, candidate);
    if (!actual) {
      unresolved.push({
        kind: "software",
        identity: softwareIdentity(candidate),
        reason: `selected or previously installed software is no longer present; record an intentional removal before exporting`,
      });
      continue;
    }
    if (typeof actual.version !== "string" || !actual.version) {
      unresolved.push({ kind: "software", identity: softwareIdentity(candidate), reason: "installed software has no reconstructable version" });
      continue;
    }
    if (!["pacman", "flatpak", "npm"].includes(actual.manager) || actual.reconstructable === false) {
      unresolved.push({
        kind: "software",
        identity: softwareIdentity(actual),
        reason: actual.reason || `selected software uses unsupported reconstruction manager ${actual.manager}`,
      });
      continue;
    }
    const item = actual.manager === "pacman" ? inventorySoftware(actual.manager, actual.name, actual.scope) || actual : actual;
    dependencies.push({
      manager: item.manager,
      name: item.name,
      version: item.version,
      ...(item.scope ? { scope: item.scope } : {}),
      ...(item.source ? { source: item.source } : {}),
      ...(item.prefix ? { prefix: item.prefix } : (candidate.prefix ? { prefix: candidate.prefix } : {})),
      ...(softwareVerificationFor(candidate, item) ? { verify: softwareVerificationFor(candidate, item) } : {}),
    });
  }
  return { dependencies, unresolved };
}

function recipeManifest(events = readJournal()) {
  const entries = recipeEntries(events);
  const artifacts = [...new Set(entries
    .map((entry) => entry.artifact)
    .filter(Boolean)
    .map((artifact) => {
      const match = /^blob:sha256:([0-9a-f]{64})$/.exec(artifact);
      if (!match) throw new Error(`shareable entry contains an invalid artifact reference: ${artifact}`);
      return match[1];
    }))].sort();
  const manifest = {
    format: RECIPE_FORMAT,
    version: RECIPE_VERSION,
    id: recipeIdentity(),
    name: recipeName(),
    entries,
    artifacts,
  };
  validateRecipeManifest(manifest);
  return manifest;
}

function validateRecipeManifest(manifest, directory = null) {
  if (!manifest || manifest.format !== RECIPE_FORMAT || ![RECIPE_VERSION, OPERATIONAL_RECIPE_VERSION].includes(manifest.version)) {
    throw new Error(`unsupported recipe format (expected ${RECIPE_FORMAT} v${RECIPE_VERSION} or v${OPERATIONAL_RECIPE_VERSION})`);
  }
  if (typeof manifest.id !== "string" || !/^[A-Za-z0-9_.:-]{1,128}$/.test(manifest.id)) {
    throw new Error("recipe id must contain only letters, numbers, '.', '_', ':' or '-'");
  }
  if (typeof manifest.name !== "string" || !manifest.name.trim() || manifest.name.length > 200) {
    throw new Error("recipe name must be a non-empty string of at most 200 characters");
  }
  if (!Array.isArray(manifest.entries) || !Array.isArray(manifest.artifacts)) {
    throw new Error("recipe must contain entries and artifacts arrays");
  }
  const seen = new Set();
  const artifactSet = new Set();
  for (const hash of manifest.artifacts) {
    if (typeof hash !== "string" || !/^[0-9a-f]{64}$/.test(hash) || artifactSet.has(hash)) {
      throw new Error(`recipe contains an invalid or duplicate artifact: ${hash}`);
    }
    artifactSet.add(hash);
  }
  for (const entry of manifest.entries) {
    if (!entry || typeof entry !== "object" || typeof entry.area !== "string" || typeof entry.key !== "string") {
      throw new Error("recipe entries need area and key strings");
    }
    if (!/^[A-Za-z0-9_.:-]{1,128}$/.test(entry.area) || !/^[A-Za-z0-9_.:-]{1,128}$/.test(entry.key)) {
      throw new Error(`recipe entry has an unsafe area or key: ${entry.area}.${entry.key}`);
    }
    const identity = `${entry.area}\u0000${entry.key}`;
    if (seen.has(identity)) throw new Error(`recipe contains duplicate entry: ${entry.area}.${entry.key}`);
    seen.add(identity);
    if (typeof entry.why !== "string" || !entry.why.trim()) throw new Error(`recipe entry ${identity} needs a why`);
    if (entry.verify !== null && typeof entry.verify !== "string") throw new Error(`recipe entry ${identity} has an invalid verify command`);
    if (entry.artifact !== null && entry.artifact !== undefined) {
      const match = /^blob:sha256:([0-9a-f]{64})$/.exec(entry.artifact || "");
      if (!match || !artifactSet.has(match[1])) throw new Error(`recipe entry ${identity} has an invalid artifact`);
    }
    const secret = containsSecret(entry.value) || containsSecret(entry.why, "why") || containsSecret(entry.verify, "verify");
    if (secret) throw new Error(`recipe entry ${identity} contains credential-shaped data; credentials must be re-obtained on the new agent`);
  }
  if (manifest.version === OPERATIONAL_RECIPE_VERSION) {
    if (!Array.isArray(manifest.dependencies)) throw new Error("operational recipe dependencies must be an array");
    for (const dependency of manifest.dependencies) {
      const validName = dependency?.manager === "npm"
        ? typeof dependency.name === "string" && /^@?[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)?$/.test(dependency.name)
        : typeof dependency?.name === "string" && /^[A-Za-z0-9@+_.-]+$/.test(dependency.name);
      if (!dependency || !["pacman", "flatpak", "npm"].includes(dependency.manager) || !validName || typeof dependency.version !== "string" || !/^[A-Za-z0-9@+_.:-]+$/.test(dependency.version)) {
        throw new Error("operational recipe dependencies must contain exact pacman, flatpak, or npm name/version pairs");
      }
      if (dependency.scope !== undefined && !["system", "user", "home"].includes(dependency.scope)) throw new Error(`operational recipe dependency ${dependency.name} has an invalid scope`);
      if (dependency.source !== undefined && (typeof dependency.source !== "string" || !/^[A-Za-z0-9_.:@+/-]{1,200}$/.test(dependency.source))) throw new Error(`operational recipe dependency ${dependency.name} has an invalid source`);
      if (dependency.prefix !== undefined && (dependency.manager !== "npm" || typeof dependency.prefix !== "string" || !dependency.prefix.startsWith("~/") || dependency.prefix.includes("..") || dependency.prefix === "~/")) throw new Error(`operational recipe dependency ${dependency.name} has an invalid npm prefix`);
      if (dependency.verify !== undefined && (typeof dependency.verify !== "string" || containsSecret(dependency.verify, "verify"))) throw new Error(`operational recipe dependency ${dependency.name} has an invalid verification command`);
    }
    if (!manifest.files || typeof manifest.files !== "object") throw new Error("operational recipe files are missing");
    for (const kind of RECIPE_FILE_KINDS) {
      if (!Array.isArray(manifest.files[kind])) throw new Error(`operational recipe files.${kind} must be an array`);
      const seenFiles = new Set();
      for (const file of manifest.files[kind]) {
        if (!file || typeof file !== "object") throw new Error(`operational recipe files.${kind} contains an invalid entry`);
        if (typeof file.source !== "string" || path.posix.isAbsolute(file.source) || file.source.includes("\\") || path.posix.normalize(file.source) !== file.source || !file.source.startsWith(`${kind}/`)) throw new Error(`operational recipe files.${kind} contains an unsafe source`);
        if (seenFiles.has(file.source)) throw new Error(`operational recipe files.${kind} contains a duplicate source`);
        seenFiles.add(file.source);
        if (typeof file.target !== "string" || !file.target.startsWith("~/") || path.posix.isAbsolute(file.target.slice(2)) || file.target.slice(2).includes("..") || file.target === "~/.fauxmarchy" || file.target.startsWith("~/.fauxmarchy/")) throw new Error(`operational recipe files.${kind} contains an unsafe target`);
        if (typeof file.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(file.sha256)) throw new Error(`operational recipe files.${kind} contains an invalid digest`);
        if (file.mode !== undefined && (!Number.isInteger(file.mode) || file.mode < 0 || file.mode > 0o777)) throw new Error(`operational recipe files.${kind} contains an invalid mode`);
        if (directory) {
          const full = path.join(directory, file.source);
          if (!fs.existsSync(full) || !fs.lstatSync(full).isFile()) throw new Error(`operational recipe is missing ${file.source}`);
          if (fs.lstatSync(full).isSymbolicLink() || sha256File(full) !== file.sha256) throw new Error(`operational recipe digest does not match ${file.source}`);
          const content = fs.readFileSync(full).toString("utf8");
          if (SECRET_VALUE.some((re) => re.test(content))) throw new Error(`operational recipe file ${file.source} contains credential-shaped data`);
        }
      }
    }
    if (manifest.verify !== undefined) {
      if (!Array.isArray(manifest.verify)) throw new Error("operational recipe verify must be an array");
      for (const check of manifest.verify) {
        if (!check || typeof check.name !== "string" || !/^[A-Za-z0-9_.:-]{1,128}$/.test(check.name) || typeof check.command !== "string" || !check.command.trim() || check.command.length > 1000) throw new Error("operational recipe contains an invalid verification command");
        if (check.timeout_ms !== undefined && (!Number.isInteger(check.timeout_ms) || check.timeout_ms < 1 || check.timeout_ms > 120000)) throw new Error(`operational recipe verification ${check.name} has an invalid timeout`);
        if (containsSecret(check.command, "command")) throw new Error(`operational recipe verification ${check.name} contains credential-shaped data`);
      }
    }
    for (const field of ["discovered", "unresolved"]) {
      if (manifest[field] !== undefined && (!Array.isArray(manifest[field]) || containsSecret(manifest[field], field))) {
        throw new Error(`operational recipe ${field} must be a non-secret array`);
      }
    }
    if (containsSecret({ id: manifest.id, name: manifest.name, dependencies: manifest.dependencies, files: manifest.files, verify: manifest.verify })) {
      throw new Error("operational recipe contains credential-shaped data; credentials must be re-obtained on the new agent");
    }
  }
  if (directory) {
    for (const hash of artifactSet) {
      const file = path.join(directory, "blobs", hash);
      if (!fs.existsSync(file) || !fs.lstatSync(file).isFile()) throw new Error(`recipe is missing artifact ${hash}`);
      if (sha256File(file) !== hash) throw new Error(`recipe artifact digest does not match its name: ${hash}`);
    }
  }
  return manifest;
}

function recipeArchiveEntries(archivePath) {
  const entries = archiveEntries(archivePath);
  for (const entry of entries) {
    if (entry.startsWith("/") || entry.split("/").includes("..")) throw new Error("recipe archive contains an unsupported or unsafe path");
    const operational = RECIPE_FILE_KINDS.some((kind) => entry === kind || entry === `${kind}/` || entry.startsWith(`${kind}/`));
    if (entry !== RECIPE_FILE && entry !== "blobs" && entry !== "blobs/" && !/^blobs\/[0-9a-f]{64}$/.test(entry) && !operational) {
      throw new Error("recipe archive contains an unsupported or unsafe path");
    }
  }
  return entries;
}

function extractRecipeArchive(archivePath, directory) {
  recipeArchiveEntries(archivePath);
  const result = spawnSync("tar", [
    "--zstd", "--extract", "--file", archivePath, "--directory", directory,
    "--no-same-owner", "--no-same-permissions", "--no-overwrite-dir",
  ], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  if (result.status !== 0) {
    const detail = result.error?.message || String(result.stderr || "tar failed").trim();
    throw new Error(`could not extract recipe archive: ${detail}`);
  }
  const manifestPath = path.join(directory, RECIPE_FILE);
  if (!fs.existsSync(manifestPath) || !fs.lstatSync(manifestPath).isFile()) throw new Error("recipe archive is missing recipe.json");
  const names = fs.readdirSync(directory);
  for (const name of names) {
    const full = path.join(directory, name);
    if (name === "blobs") {
      if (!fs.lstatSync(full).isDirectory()) throw new Error("recipe archive contains a non-directory blobs entry");
      for (const blob of fs.readdirSync(full)) {
        if (!/^[0-9a-f]{64}$/.test(blob) || !fs.lstatSync(path.join(full, blob)).isFile()) {
          throw new Error(`recipe archive contains an invalid artifact entry: ${blob}`);
        }
      }
    } else if (RECIPE_FILE_KINDS.includes(name)) {
      if (!fs.lstatSync(full).isDirectory()) throw new Error(`recipe archive contains a non-directory ${name} entry`);
    } else if (name !== RECIPE_FILE || !fs.lstatSync(full).isFile()) {
      throw new Error(`recipe archive contains an invalid entry: ${name}`);
    }
  }
  let manifest;
  try { manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")); } catch { throw new Error("recipe.json is not valid JSON"); }
  validateRecipeManifest(manifest, directory);
  if (manifest.version === OPERATIONAL_RECIPE_VERSION) {
    for (const kind of RECIPE_FILE_KINDS) for (const file of manifest.files[kind]) {
      const full = path.join(directory, file.source);
      if (!fs.existsSync(full) || !fs.lstatSync(full).isFile() || fs.lstatSync(full).isSymbolicLink()) throw new Error(`recipe archive contains an invalid file: ${file.source}`);
    }
  }
  return manifest;
}

function exportRecipe(outputFd = 1) {
  if (!fs.existsSync(STATE_DIR)) throw new Error(`state directory does not exist: ${STATE_DIR}`);
  const manifest = recipeManifest();
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "oc-recipe-export-"));
  const recipePath = path.join(tempRoot, RECIPE_FILE);
  try {
    fs.writeFileSync(recipePath, JSON.stringify(manifest, null, 2) + "\n", { mode: 0o600 });
    if (manifest.artifacts.length) ensureDir(path.join(tempRoot, "blobs"));
    for (const hash of manifest.artifacts) {
      const source = path.join(BLOBS, hash);
      if (!fs.existsSync(source) || !fs.lstatSync(source).isFile() || sha256File(source) !== hash) {
        throw new Error(`cannot export shareable recipe: invalid artifact ${hash}`);
      }
      fs.copyFileSync(source, path.join(tempRoot, "blobs", hash), fs.constants.COPYFILE_EXCL);
    }
    const members = [RECIPE_FILE];
    if (manifest.artifacts.length) members.push("blobs");
    const result = spawnSync("tar", [
      "--zstd", "--create", "--file=-", "--sort=name", "--directory", tempRoot, ...members,
    ], { stdio: ["ignore", outputFd, "pipe"] });
    if (result.status !== 0) {
      const detail = result.error?.message || String(result.stderr || "tar failed").trim();
      throw new Error(`could not export recipe: ${detail}`);
    }
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
}

function verifyRecipeArchive(inputFd = 0) {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "oc-recipe-verify-"));
  const archivePath = path.join(tempRoot, "recipe.tar.zst");
  const extracted = path.join(tempRoot, "recipe");
  fs.mkdirSync(extracted, { mode: 0o700 });
  try {
    copyFd(inputFd, archivePath);
    return extractRecipeArchive(archivePath, extracted);
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
}

function comparableRecipeEntry(entry) {
  return JSON.stringify(recipeEntry(entry, entry.area, entry.key));
}

function diffRecipe(manifest) {
  validateRecipeManifest(manifest);
  const desired = new Map(manifest.entries.map((entry) => [`${entry.area}\u0000${entry.key}`, entry]));
  const state = currentState();
  const added = [];
  const changed = [];
  const removed = [];
  const protectedEntries = [];
  for (const [identity, entry] of desired) {
    const [area, key] = identity.split("\u0000");
    const current = state[area]?.[key];
    if (!current) { added.push(`${area}.${key}`); continue; }
    if (current.shareable !== true) { protectedEntries.push(`${area}.${key}`); continue; }
    if (JSON.stringify(recipeEntry(current, area, key)) !== JSON.stringify(entry)) changed.push(`${area}.${key}`);
  }
  for (const area of Object.keys(state)) for (const key of Object.keys(state[area])) {
    const current = state[area][key];
    if (current.shareable === true && current.recipe_id === manifest.id && !desired.has(`${area}\u0000${key}`)) removed.push(`${area}.${key}`);
  }

  // Operational files and resolved dependencies are recorded in the installed
  // recipe metadata rather than the shareable journal. Include them in the
  // proposal so a directory revision cannot be confirmed on a false "clean"
  // comparison.
  if (manifest.version === OPERATIONAL_RECIPE_VERSION) {
    const installed = recipeInstallMetadata();
    const desiredFiles = new Map();
    for (const kind of RECIPE_FILE_KINDS) for (const file of manifest.files?.[kind] || []) {
      desiredFiles.set(`${kind}\u0000${file.source}`, { ...file, kind });
    }
    const installedFiles = new Map((installed?.files || []).map((file) => [`${file.kind}\u0000${file.source}`, file]));
    for (const [identity, file] of desiredFiles) {
      const current = installedFiles.get(identity);
      const label = `file.${file.kind}.${file.source}`;
      if (!current) added.push(label);
      else if (JSON.stringify({ source: current.source, target: current.target, sha256: current.sha256, mode: current.mode })
        !== JSON.stringify({ source: file.source, target: file.target, sha256: file.sha256, mode: file.mode })) changed.push(label);
    }
    for (const [identity, file] of installedFiles) {
      if (!desiredFiles.has(identity)) removed.push(`file.${file.kind}.${file.source}`);
    }

    const dependencyIdentity = (dependency) => `${dependency.manager}.${dependency.name}.${softwareScope(dependency.manager, dependency.scope)}`;
    const desiredDependencies = new Map((manifest.dependencies || []).map((dependency) => [dependencyIdentity(dependency), dependency]));
    const installedDependencies = new Map((installed?.dependencies || []).map((dependency) => [dependencyIdentity(dependency), dependency]));
    for (const [identity, dependency] of desiredDependencies) {
      const current = installedDependencies.get(identity);
      if (!current) added.push(`software.${identity}`);
      else if (JSON.stringify({ version: current.resolved_version || current.version, source: current.source, prefix: current.prefix })
        !== JSON.stringify({ version: dependency.version, source: dependency.source, prefix: dependency.prefix })) changed.push(`software.${identity}`);
    }
    for (const [identity] of installedDependencies) {
      if (!desiredDependencies.has(identity)) removed.push(`software.${identity}`);
    }
  }
  return { clean: !added.length && !changed.length && !removed.length && !protectedEntries.length, added, changed, removed, protected: protectedEntries };
}

function copyStateDirectory(stage) {
  if (!fs.existsSync(STATE_DIR)) return;
  for (const name of fs.readdirSync(STATE_DIR)) {
    fs.cpSync(path.join(STATE_DIR, name), path.join(stage, name), { recursive: true, force: true, dereference: false });
  }
}

function applyRecipeToStage(manifest, extracted, stage, mode) {
  const journal = path.join(stage, "journal.jsonl");
  const events = fs.existsSync(journal) ? readStrictJournal(journal) : [];
  const state = currentState(events);
  if (mode === "install" && events.some((event) => event.kind !== "baseline")) {
    const foreign = Object.values(state).flatMap((area) => Object.values(area)).some((entry) =>
      entry.shareable !== true || entry.recipe_id !== manifest.id,
    );
    if (foreign) throw new Error("recipe install requires a fresh or baseline-only state; use recipe update to preserve personal state");
  }
  ensureDir(path.join(stage, "blobs"));
  for (const hash of manifest.artifacts) {
    const source = path.join(extracted, "blobs", hash);
    const destination = path.join(stage, "blobs", hash);
    if (!fs.existsSync(destination) || sha256File(destination) !== hash) fs.copyFileSync(source, destination, fs.constants.COPYFILE_FICLONE);
  }

  const desired = new Map(manifest.entries.map((entry) => [`${entry.area}\u0000${entry.key}`, entry]));
  for (const [identity, entry] of desired) {
    const [area, key] = identity.split("\u0000");
    const current = state[area]?.[key];
    if (current && current.shareable === true && current.recipe_id && current.recipe_id !== manifest.id) {
      throw new Error(`recipe ${manifest.id} cannot overwrite ${area}.${key}; it belongs to recipe ${current.recipe_id}`);
    }
    if (current && current.shareable !== true) continue; // update never overwrites personal state
    if (current && current.recipe_id === manifest.id && JSON.stringify(recipeEntry(current, area, key)) === JSON.stringify(entry)) continue;
    events.push({
      ts: new Date().toISOString(),
      writer: "recipe",
      area,
      key,
      value: entry.value,
      why: entry.why,
      verify: entry.verify || null,
      artifact: entry.artifact || null,
      shareable: true,
      recipe_id: manifest.id,
    });
  }
  for (const area of Object.keys(state)) for (const key of Object.keys(state[area])) {
    const current = state[area][key];
    if (current.shareable === true && current.recipe_id === manifest.id && !desired.has(`${area}\u0000${key}`)) {
      events.push({ ts: new Date().toISOString(), writer: "recipe", kind: "remove", area, key, shareable: true, recipe_id: manifest.id });
    }
  }
  ensureDir(stage);
  fs.writeFileSync(journal, events.length ? events.map((event) => JSON.stringify(event)).join("\n") + "\n" : "");
  fs.writeFileSync(path.join(stage, "state.yaml"), renderStateYaml(events));
  if (fs.existsSync(path.join(stage, "baseline.json"))) validateStateFiles(stage);
}

function recipeInstallMetadata() {
  const file = path.join(STATE_DIR, RECIPE_INSTALL_FILE);
  if (!fs.existsSync(file)) return null;
  let metadata;
  try { metadata = JSON.parse(fs.readFileSync(file, "utf8")); } catch { throw new Error("installed recipe metadata is not valid JSON"); }
  if (!metadata || typeof metadata.id !== "string") throw new Error("installed recipe metadata is invalid");
  return metadata;
}

function exportOperationalRecipe(outputFd = 1) {
  const installed = recipeInstallMetadata();
  if (!installed) ensureRecipeDraft(process.env.FAUXMARCHY_RECIPE_NAME || null);
  const identity = installed?.id || recipeIdentity();
  const name = installed?.name || recipeName();
  const selectedEntries = selectedRecipeEntries(readJournal(), identity)
    .filter((entry) => entry.area !== "recipe_files");
  const reconciled = reconcileRecipeDependencies(identity, installed);
  const dependencies = reconciled.dependencies.sort((a, b) => `${a.manager}:${a.name}:${softwareScope(a.manager, a.scope)}`.localeCompare(`${b.manager}:${b.name}:${softwareScope(b.manager, b.scope)}`));
  const unresolved = [...reconciled.unresolved];

  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "oc-operational-recipe-export-"));
  try {
    const files = { configuration: [], skills: [], integrations: [], artifacts: [] };
    const sources = new Set();
    const fileVerificationCommands = new Map();
    const recordedFiles = recipeFileSelections(readJournal(), identity);
    const filesByTarget = new Map();
    for (const file of installed?.files || []) if (file?.target) filesByTarget.set(file.target, file);
    for (const file of recordedFiles) if (file?.target) filesByTarget.set(file.target, file);
    const filesToExport = [...filesByTarget.values()];
    for (const file of filesToExport) {
      if (!file || !RECIPE_FILE_KINDS.includes(file.kind)) {
        unresolved.push({ kind: "file", identity: String(file?.target || "unknown"), reason: "selected file has no supported recipe category" });
        continue;
      }
      const fallbackSource = typeof file.source === "string" ? file.source : `${file.kind}/${String(file.target || "").replace(/^~\//, "")}`;
      const source = path.posix.normalize(fallbackSource);
      if (source !== fallbackSource || !source.startsWith(`${file.kind}/`) || source.includes("..") || sources.has(source)) {
        unresolved.push({ kind: "file", identity: String(file.target || fallbackSource), reason: "selected file has an unsafe or duplicate recipe source" });
        continue;
      }
      const target = homeTarget(file.target);
      if (!fs.existsSync(target) || !fs.lstatSync(target).isFile() || fs.lstatSync(target).isSymbolicLink()) {
        unresolved.push({ kind: "file", identity: file.target, reason: "selected file is missing or not a regular file" });
        continue;
      }
      const digest = sha256File(target);
      const destination = path.join(tempRoot, source);
      ensureDir(path.dirname(destination));
      fs.copyFileSync(target, destination);
      const exported = {
        source,
        target: file.target,
        sha256: digest,
        ...(file.mode === undefined ? {} : { mode: file.mode }),
      };
      files[file.kind].push(exported);
      if (file.verify) fileVerificationCommands.set(source, file.verify);
      sources.add(source);
    }

    const artifacts = [...new Set(selectedEntries.map((entry) => entry.artifact).filter(Boolean).map((artifact) => {
      const match = /^blob:sha256:([0-9a-f]{64})$/.exec(artifact);
      if (!match) throw new Error(`shareable entry contains an invalid artifact reference: ${artifact}`);
      return match[1];
    }))].sort();
    if (artifacts.length) ensureDir(path.join(tempRoot, "blobs"));
    for (const hash of artifacts) {
      const source = path.join(BLOBS, hash);
      if (!fs.existsSync(source) || !fs.lstatSync(source).isFile() || sha256File(source) !== hash) throw new Error(`cannot export shareable artifact ${hash}`);
      fs.copyFileSync(source, path.join(tempRoot, "blobs", hash));
    }

    const verificationPlan = [];
    const verificationNames = new Set();
    const previousChecks = new Map((installed?.verification_plan || [])
      .filter((check) => check && typeof check.name === "string" && typeof check.command === "string")
      .map((check) => [check.name, check]));
    const generatedPreviousNames = new Set();
    const previousDependencyVerificationCounts = new Map();
    for (const dependency of installed?.dependencies || []) {
      const base = `software.${dependency.manager}.${dependency.name.replace(/[^A-Za-z0-9_.:-]/g, "-")}`;
      previousDependencyVerificationCounts.set(base, (previousDependencyVerificationCounts.get(base) || 0) + 1);
    }
    for (const dependency of installed?.dependencies || []) {
      const base = `software.${dependency.manager}.${dependency.name.replace(/[^A-Za-z0-9_.:-]/g, "-")}`;
      generatedPreviousNames.add(previousDependencyVerificationCounts.get(base) > 1
        ? `${base}.${softwareScope(dependency.manager, dependency.scope)}`
        : base);
    }
    for (const file of installed?.files || []) {
      if (file?.kind && file?.source) generatedPreviousNames.add(`file.${file.kind}.${file.source.replace(/[^A-Za-z0-9_.:-]/g, "-")}`.slice(0, 120));
    }
    for (const event of readJournal()) {
      if (event?.kind === "remove" && event.area && event.key) generatedPreviousNames.add(`${event.area}.${event.key}`);
    }
    for (const entry of selectedEntries) {
      if (!entry.verify || verificationNames.has(`${entry.area}.${entry.key}`)) continue;
      verificationNames.add(`${entry.area}.${entry.key}`);
      verificationPlan.push({ name: `${entry.area}.${entry.key}`, command: entry.verify });
    }
    const dependencyVerificationCounts = new Map();
    for (const dependency of dependencies) {
      const base = `software.${dependency.manager}.${dependency.name.replace(/[^A-Za-z0-9_.:-]/g, "-")}`;
      dependencyVerificationCounts.set(base, (dependencyVerificationCounts.get(base) || 0) + 1);
    }
    for (const dependency of dependencies) {
      const base = `software.${dependency.manager}.${dependency.name.replace(/[^A-Za-z0-9_.:-]/g, "-")}`;
      const name = dependencyVerificationCounts.get(base) > 1
        ? `${base}.${softwareScope(dependency.manager, dependency.scope)}`
        : base;
      if (dependency.verify && !verificationNames.has(name)) {
        verificationNames.add(name);
        verificationPlan.push({ name, command: dependency.verify });
      }
    }
    for (const kind of RECIPE_FILE_KINDS) for (const file of files[kind]) {
      const name = `file.${kind}.${file.source.replace(/[^A-Za-z0-9_.:-]/g, "-")}`.slice(0, 120);
      if (verificationNames.has(name)) continue;
      verificationNames.add(name);
      const generated = `test -f ${portableHomeTarget(file.target)} && test "$(sha256sum ${portableHomeTarget(file.target)} | awk '{print $1}')" = ${shellQuote(file.sha256)}`;
      const previous = previousChecks.get(name)?.command;
      const selected = fileVerificationCommands.get(file.source);
      const selectedPreserved = selected && !selected.includes("sha256sum") ? selected : null;
      const preserved = previous && !previous.includes("sha256sum") ? previous : null;
      verificationPlan.push({ name, command: selectedPreserved || preserved || generated });
    }
    for (const check of previousChecks.values()) {
      if (verificationNames.has(check.name) || generatedPreviousNames.has(check.name)) continue;
      verificationNames.add(check.name);
      verificationPlan.push({
        name: check.name,
        command: check.command,
        ...(check.timeout_ms === undefined ? {} : { timeout_ms: check.timeout_ms }),
      });
    }

    const manifest = {
      format: RECIPE_FORMAT,
      version: OPERATIONAL_RECIPE_VERSION,
      id: identity,
      name,
      entries: selectedEntries,
      artifacts,
      dependencies,
      files,
      verify: verificationPlan,
      unresolved,
    };
    validateRecipeManifest(manifest, tempRoot);
    fs.writeFileSync(path.join(tempRoot, RECIPE_FILE), JSON.stringify(manifest, null, 2) + "\n", { mode: 0o600 });
    const members = [RECIPE_FILE, ...RECIPE_FILE_KINDS.filter((kind) => files[kind].length)];
    if (artifacts.length) members.push("blobs");
    const result = spawnSync("tar", [
      "--zstd", "--create", "--file=-", "--sort=name", "--directory", tempRoot, ...members,
    ], { stdio: ["ignore", outputFd, "pipe"] });
    if (result.status !== 0) {
      const detail = result.error?.message || String(result.stderr || "tar failed").trim();
      throw new Error(`could not export operational recipe: ${detail}`);
    }
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
}

function shellQuote(value) {
  return `'${String(value).replaceAll("'", "'\\''")}'`;
}

function portableHomeTarget(target) {
  const relative = String(target).replace(/^~\//, "").replace(/["\\$`]/g, "\\$&");
  return `"$HOME/${relative}"`;
}

function homeTarget(target) {
  if (typeof target !== "string" || !target.startsWith("~/")) throw new Error("recipe targets must be below the guest home");
  const relative = path.posix.normalize(target.slice(2));
  if (!relative || relative === "." || relative.startsWith("../") || relative.includes("/../") || relative === ".fauxmarchy" || relative.startsWith(".fauxmarchy/")) throw new Error(`unsafe recipe target: ${target}`);
  const home = path.resolve(os.homedir());
  const resolved = path.resolve(home, relative);
  if (resolved !== home && !resolved.startsWith(`${home}${path.sep}`)) throw new Error(`unsafe recipe target: ${target}`);
  return resolved;
}

function packageVersion(name) {
  try {
    const output = execFileSync("pacman", ["-Q", name], { encoding: "utf8", timeout: 20000, stdio: ["ignore", "pipe", "pipe"] }).trim();
    const fields = output.split(/\s+/);
    return fields[0] === name && fields.length > 1 ? fields.slice(1).join(" ") : null;
  } catch {
    return null;
  }
}

function packageInfo(name) {
  const output = run("pacman", ["-Qi", name]);
  const fields = {};
  for (const line of output.split("\n")) {
    const match = /^([^:]+):\s*(.*)$/.exec(line);
    if (match) fields[match[1].trim()] = match[2].trim();
  }
  return {
    version: packageVersion(name),
    source: fields.Repository && fields.Repository !== "None" ? fields.Repository : "pacman",
  };
}

function inventorySoftware(manager, name, scope = null) {
  const matches = discoverSoftware().filter((candidate) => candidate.manager === manager && candidate.name === name);
  const item = scope
    ? matches.find((candidate) => candidate.scope === scope) || null
    : matches.length === 1 ? matches[0] : null;
  if (item && manager === "pacman") {
    const info = packageInfo(name);
    return { ...item, version: info.version || item.version, source: info.source || item.source };
  }
  return item;
}

function npmVerification(name, prefix = null) {
  return `npm${prefix ? ` --prefix ${portableHomeTarget(prefix)}` : ""} list --global --depth=0 ${name}`;
}

function softwareVerification(item) {
  if (item.manager === "pacman") return `pacman -Q ${item.name}`;
  if (item.manager === "flatpak") return `flatpak ${softwareScope(item.manager, item.scope) === "system" ? "--system" : "--user"} info ${item.name}`;
  if (item.manager === "npm") return npmVerification(item.name, item.prefix || null);
  if (item.manager === "home") return `test -x ${item.name}`;
  return item.verification || null;
}

function softwareValue(item, extra = {}) {
  return {
    manager: item.manager,
    name: item.name,
    version: item.version,
    scope: item.scope || "unknown",
    source: item.source || item.manager,
    ...(item.prefix ? { prefix: item.prefix } : {}),
    verification: softwareVerification(item),
    reconstructable: item.reconstructable !== false,
    ...extra,
  };
}

function recordSoftwareInstall(flags) {
  if (!flags.manager || !flags.name) throw new Error("software record-install needs --manager and --name");
  const installed = inventorySoftware(flags.manager, flags.name, flags.scope || null);
  if (!installed) throw new Error(`software is not installed: ${flags.manager}:${flags.name}`);
  const item = softwareValue(installed, {
    ...(flags.source ? { source: flags.source } : {}),
    ...(flags.scope ? { scope: flags.scope } : {}),
  });
  if (flags.version && item.version !== flags.version) throw new Error(`installed ${flags.manager}:${flags.name} is ${item.version || "unknown"}, not ${flags.version}`);
  const verify = flags.verify || item.verification;
  const state = currentState();
  const existing = softwareStateEntry(state, item.manager, item.name, item.scope);
  return record({
    area: "software",
    key: existing?.key || softwareKey(item.manager, item.name, item.scope),
    value: item,
    why: flags.why,
    verify,
    writer: flags.writer || "agent",
    shareable: flags.shareable === true,
    recipe_id: flags.recipe_id || null,
  });
}

function recordSoftwareRemoval(flags) {
  if (!flags.manager || !flags.name) throw new Error("software record-remove needs --manager and --name");
  const state = currentState();
  const matching = Object.entries(state.software || {})
    .filter(([, entry]) => entry.value?.manager === flags.manager && entry.value?.name === flags.name);
  if (!flags.scope && matching.length > 1) throw new Error(`software removal is ambiguous; specify --scope for ${flags.manager}:${flags.name}`);
  const scope = flags.scope || matching[0]?.[1]?.value?.scope || softwareScope(flags.manager, null);
  if (inventorySoftware(flags.manager, flags.name, scope)) throw new Error(`software is still installed: ${flags.manager}:${flags.name}`);
  const existing = softwareStateEntry(state, flags.manager, flags.name, scope);
  const previous = existing?.entry?.value || {
    manager: flags.manager,
    name: flags.name,
    version: flags.version || null,
    scope,
    source: flags.source || flags.manager,
  };
  return record({
    area: "software",
    key: existing?.key || softwareKey(flags.manager, flags.name, scope),
    value: { ...previous, scope, removed: true },
    why: flags.why,
    verify: flags.verify || `! command -v ${flags.name}`,
    writer: flags.writer || "agent",
    shareable: false,
    kind: "remove",
  });
}

function rejectPrivateRecipeTarget(target) {
  const relative = target.replace(/^~\//, "");
  if (/(^|\/)(auth|credentials?|secrets?|tokens?|keyring|private|\.env)(\.|\/|$)/i.test(relative) || /(^|\/)id_ed25519(?:\.pub)?$/.test(relative)) {
    throw new Error(`refusing to select a private or credential path for sharing: ${target}`);
  }
}

function normalizeRecipeTargetInput(target) {
  if (target.startsWith("~/")) return target;
  const home = path.resolve(os.homedir());
  const resolved = path.resolve(target);
  if (resolved === home || !resolved.startsWith(`${home}${path.sep}`)) throw new Error("recipe file targets must be below the guest home");
  return `~/${path.relative(home, resolved).split(path.sep).join("/")}`;
}

function selectRecipeFile(flags) {
  if (!RECIPE_FILE_KINDS.includes(flags.kind)) throw new Error(`recipe select-file needs --kind ${RECIPE_FILE_KINDS.join("|")}`);
  if (!flags.target) throw new Error("recipe select-file needs --target");
  const targetSpec = normalizeRecipeTargetInput(flags.target);
  rejectPrivateRecipeTarget(targetSpec);
  const target = homeTarget(targetSpec);
  if (!fs.existsSync(target) || !fs.lstatSync(target).isFile() || fs.lstatSync(target).isSymbolicLink()) throw new Error(`recipe file is not a regular file: ${targetSpec}`);
  const relative = targetSpec.replace(/^~\//, "");
  const source = flags.source || `${flags.kind}/${relative}`;
  const normalized = path.posix.normalize(source);
  if (normalized !== source || !source.startsWith(`${flags.kind}/`) || source.includes("..")) throw new Error(`recipe file source is unsafe: ${source}`);
  const stat = fs.statSync(target);
  const value = {
    kind: flags.kind,
    source,
    target: targetSpec,
    sha256: sha256File(target),
    mode: stat.mode & 0o777,
  };
  const recipe = ensureRecipeDraft();
  const key = `file-${flags.kind}-${crypto.createHash("sha256").update(targetSpec).digest("hex").slice(0, 24)}`;
  return record({
    area: "recipe_files",
    key,
    value,
    why: flags.why,
    verify: flags.verify || `test -f ${portableHomeTarget(targetSpec)} && test "$(sha256sum ${portableHomeTarget(targetSpec)} | awk '{print $1}')" = ${shellQuote(value.sha256)}`,
    writer: flags.writer || "agent",
    shareable: true,
    recipe_id: recipe.id,
  });
}

function resolveRecipeDependencies(manifest) {
  const resolved = [];
  for (const dependency of manifest.dependencies || []) {
    let actual = null;
    const scope = dependency.scope || (dependency.manager === "pacman" ? "system" : dependency.manager === "flatpak" ? "user" : "home");
    if (dependency.manager === "pacman") actual = packageVersion(dependency.name);
    else if (dependency.manager === "flatpak") {
      const result = spawnSync("flatpak", [scope === "system" ? "--system" : "--user", "info", "--show-version", dependency.name], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 20000 });
      if (result.status === 0) actual = String(result.stdout || "").trim() || "unknown";
    } else if (dependency.manager === "npm") {
      const result = spawnSync("npm", npmRecipeArgs({ ...dependency, scope }, ["list", "--global", "--depth=0", dependency.name, "--json"]), { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 20000 });
      const parsed = jsonOutput(String(result.stdout || ""));
      actual = parsed?.dependencies?.[dependency.name]?.version || null;
    }
    if (actual !== dependency.version) {
      let args;
      let command;
      if (dependency.manager === "pacman") {
        if (dependency.source === "aur") throw new Error(`cannot reconstruct AUR dependency ${dependency.name} automatically; export its source or install it manually`);
        command = "sudo";
        args = ["pacman", "-S", "--needed", "--noconfirm", `${dependency.name}=${dependency.version}`];
      } else if (dependency.manager === "flatpak") {
        command = scope === "system" ? "sudo" : "flatpak";
        args = scope === "system"
          ? ["flatpak", "install", "--system", "--noninteractive", dependency.source || "flathub", dependency.name]
          : ["install", "--user", "--noninteractive", dependency.source || "flathub", dependency.name];
      } else if (dependency.manager === "npm") {
        command = scope === "system" ? "sudo" : "npm";
        args = scope === "system"
          ? ["npm", "install", "--global", "--no-audit", "--no-fund", `${dependency.name}@${dependency.version}`]
          : npmRecipeArgs({ ...dependency, scope }, ["install", "--global", "--no-audit", "--no-fund", `${dependency.name}@${dependency.version}`]);
      } else {
        throw new Error(`unsupported dependency manager ${dependency.manager}`);
      }
      const result = spawnSync(command, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 120000 });
      if (result.status !== 0) throw new Error(`could not install ${dependency.manager} dependency ${dependency.name}=${dependency.version}: ${String(result.stderr || result.stdout || "install failed").trim()}`);
      if (dependency.manager === "pacman") actual = packageVersion(dependency.name);
      else if (dependency.manager === "npm") {
        const check = spawnSync("npm", npmRecipeArgs({ ...dependency, scope }, ["list", "--global", "--depth=0", dependency.name, "--json"]), { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 20000 });
        actual = jsonOutput(String(check.stdout || ""))?.dependencies?.[dependency.name]?.version || null;
      } else {
        const check = spawnSync("flatpak", [scope === "system" ? "--system" : "--user", "info", "--show-version", dependency.name], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 20000 });
        actual = check.status === 0 ? String(check.stdout || "").trim() : null;
      }
    }
    if (actual !== dependency.version) throw new Error(`dependency ${dependency.name} resolved to ${actual || "missing"}, expected ${dependency.version}`);
    resolved.push({ ...dependency, scope, resolved_version: actual });
  }
  return resolved;
}

function metadataFiles(metadata) {
  return new Map((metadata?.files || []).map((file) => [file.target, file]));
}

function applyRecipeFiles(manifest, extracted, previous) {
  const desired = [];
  for (const kind of RECIPE_FILE_KINDS) for (const file of manifest.files?.[kind] || []) desired.push({ ...file, kind });
  const owners = metadataFiles(previous);
  const backups = [];
  const created = [];
  const modeChanges = [];
  const applied = [];
  let finalized = false;
  const rollback = () => {
    if (finalized) return;
    for (const target of created) fs.rmSync(target, { force: true });
    for (const change of modeChanges) {
      try { fs.chmodSync(change.target, change.mode); } catch {}
    }
    for (const backup of backups) {
      if (fs.existsSync(backup.target)) fs.rmSync(backup.target, { force: true });
      if (fs.existsSync(backup.backup)) fs.renameSync(backup.backup, backup.target);
    }
  };
  const finalize = () => {
    finalized = true;
    for (const backup of backups) fs.rmSync(backup.backup, { force: true });
  };
  try {
    for (const file of desired) {
      const source = path.join(extracted, file.source);
      const target = homeTarget(file.target);
      if (!fs.existsSync(source) || !fs.lstatSync(source).isFile() || fs.lstatSync(source).isSymbolicLink() || sha256File(source) !== file.sha256) throw new Error(`recipe file failed digest validation: ${file.source}`);
      const existing = fs.existsSync(target) ? fs.lstatSync(target) : null;
      if (existing && !existing.isFile()) throw new Error(`recipe target is not a regular file: ${file.target}`);
      if (existing && sha256File(target) === file.sha256) {
        if (file.mode !== undefined && (existing.mode & 0o777) !== file.mode) {
          modeChanges.push({ target, mode: existing.mode & 0o777 });
          fs.chmodSync(target, file.mode);
        }
        applied.push({ source: file.source, target: file.target, kind: file.kind, sha256: file.sha256, mode: file.mode, recipe_id: manifest.id });
        continue;
      }
      const owner = owners.get(file.target);
      if (existing && (!owner || owner.recipe_id !== manifest.id)) throw new Error(`refusing to overwrite existing personal or foreign file: ${file.target}`);
      const parent = path.dirname(target);
      ensureDir(parent);
      const temporary = path.join(parent, `.oc-recipe-file-${process.pid}-${crypto.randomBytes(6).toString("hex")}`);
      fs.copyFileSync(source, temporary);
      if (file.mode !== undefined) fs.chmodSync(temporary, file.mode);
      if (existing) {
        const backup = path.join(parent, `.oc-recipe-backup-${process.pid}-${crypto.randomBytes(6).toString("hex")}`);
        fs.renameSync(target, backup);
        backups.push({ target, backup });
      } else created.push(target);
      fs.renameSync(temporary, target);
      applied.push({ source: file.source, target: file.target, kind: file.kind, sha256: file.sha256, mode: file.mode, recipe_id: manifest.id });
    }
    return { files: applied, rollback, finalize };
  } catch (error) {
    rollback();
    throw error;
  }
}

function verifyInstalledRecipe(manifest) {
  const checks = [];
  for (const check of manifest.verify || []) {
    const result = spawnSync("/bin/sh", ["-lc", check.command], { cwd: os.homedir(), encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: check.timeout_ms || 20000 });
    if (result.status !== 0) throw new Error(`recipe verification ${check.name} failed: ${String(result.stderr || result.stdout || "command failed").trim().slice(0, 400)}`);
    checks.push({ name: check.name, status: "passed" });
  }
  return checks;
}

function applyOperationalRecipe(manifest, extracted, mode) {
  const previous = recipeInstallMetadata();
  if (previous && previous.id !== manifest.id) throw new Error(`recipe ${manifest.id} cannot update installed recipe ${previous.id}`);
  if (mode === "install" && previous && previous.id !== manifest.id) throw new Error(`recipe install would replace installed recipe ${previous.id}`);
  const resolvedDependencies = resolveRecipeDependencies(manifest);
  const fileTransaction = applyRecipeFiles(manifest, extracted, previous);
  try {
    const verification = verifyInstalledRecipe(manifest);
    return {
      metadata: {
        format: "fauxmarchy-installed-recipe",
        version: 1,
        id: manifest.id,
        name: manifest.name,
        installed_at: new Date().toISOString(),
        dependencies: resolvedDependencies,
        files: fileTransaction.files,
        verification,
        verification_plan: manifest.verify || [],
      },
      fileTransaction,
    };
  } catch (error) {
    fileTransaction.rollback();
    throw error;
  }
}

function functionalVerifyRecipe(inputFd = 0) {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "oc-recipe-functional-"));
  const archivePath = path.join(tempRoot, "recipe.tar.zst");
  const extracted = path.join(tempRoot, "recipe");
  fs.mkdirSync(extracted, { mode: 0o700 });
  try {
    copyFd(inputFd, archivePath);
    const manifest = extractRecipeArchive(archivePath, extracted);
    if (manifest.version !== OPERATIONAL_RECIPE_VERSION) throw new Error("functional verification requires a version 2 operational recipe");
    const installed = recipeInstallMetadata();
    if (!installed) throw new Error("recipe has not been installed");
    if (installed.id !== manifest.id) throw new Error(`installed recipe is ${installed.id}, requested ${manifest.id}`);
    for (const kind of RECIPE_FILE_KINDS) for (const file of manifest.files[kind]) {
      const target = homeTarget(file.target);
      if (!fs.existsSync(target) || !fs.lstatSync(target).isFile() || sha256File(target) !== file.sha256) throw new Error(`installed ${kind} file is missing or changed: ${file.target}`);
    }
    for (const dependency of manifest.dependencies || []) {
      let actual = null;
      if (dependency.manager === "pacman") actual = packageVersion(dependency.name);
      else if (dependency.manager === "npm") {
        const scope = dependency.scope || "home";
        const check = spawnSync("npm", npmRecipeArgs({ ...dependency, scope }, ["list", "--global", "--depth=0", dependency.name, "--json"]), { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 20000 });
        actual = jsonOutput(String(check.stdout || ""))?.dependencies?.[dependency.name]?.version || null;
      } else if (dependency.manager === "flatpak") {
        const scope = dependency.scope || "user";
        const check = spawnSync("flatpak", [scope === "system" ? "--system" : "--user", "info", "--show-version", dependency.name], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 20000 });
        actual = check.status === 0 ? String(check.stdout || "").trim() : null;
      }
      const recorded = (installed.dependencies || []).find((item) => item.manager === dependency.manager
        && item.name === dependency.name
        && softwareScope(item.manager, item.scope) === softwareScope(dependency.manager, dependency.scope));
      if (actual !== dependency.version || !recorded || recorded.resolved_version !== dependency.version) throw new Error(`installed dependency ${dependency.name} is not at the resolved recipe version`);
    }
    const verification = verifyInstalledRecipe(manifest);
    return { id: manifest.id, archive_integrity: true, installed_functionality: true, verification };
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
}

function installRecipe(inputFd = 0, mode = "install") {
  return withStateLock(() => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "oc-recipe-import-"));
    const archivePath = path.join(tempRoot, "recipe.tar.zst");
    const extracted = path.join(tempRoot, "recipe");
    fs.mkdirSync(extracted, { mode: 0o700 });
    const stage = fs.mkdtempSync(path.join(stateParent(), ".oc-state-stage-"));
    let fileTransaction = null;
    try {
      copyFd(inputFd, archivePath);
      const manifest = extractRecipeArchive(archivePath, extracted);
      copyStateDirectory(stage);
      applyRecipeToStage(manifest, extracted, stage, mode);
      const operational = manifest.version === OPERATIONAL_RECIPE_VERSION ? applyOperationalRecipe(manifest, extracted, mode) : null;
      if (operational) {
        fileTransaction = operational.fileTransaction;
        fs.writeFileSync(path.join(stage, RECIPE_INSTALL_FILE), JSON.stringify(operational.metadata, null, 2) + "\n", { mode: 0o600 });
      }
      commitStateDirectory(stage);
      if (fileTransaction) fileTransaction.finalize();
      return manifest;
    } catch (error) {
      if (fileTransaction) {
        if (error && error.stateInstalled) fileTransaction.finalize();
        else fileTransaction.rollback();
      }
      throw error;
    } finally {
      if (fs.existsSync(stage)) fs.rmSync(stage, { recursive: true, force: true });
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });
}

// ─── CLI ────────────────────────────────────────────────────────────────────

function parseArgs(argv) {
  const [, , cmd, ...rest] = argv;
  const flags = {};
  const positionals = [];
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (!arg.startsWith("--")) { positionals.push(arg); continue; }
    const name = arg.slice(2);
    const next = rest[i + 1];
    if (next === undefined || next.startsWith("--")) flags[name] = true;
    else { flags[name] = next; i++; }
  }
  return { cmd, flags, positionals };
}

function main() {
  const { cmd, flags, positionals } = parseArgs(process.argv);
  switch (cmd) {
    case "record": {
      const event = record({
        area: flags.area, key: flags.key, value: flags.value,
        why: flags.why, verify: flags.verify, artifact: flags.artifact,
        writer: flags.writer || "agent",
        shareable: flags.shareable === true,
        recipe_id: flags.recipe_id || null,
      });
      console.log(`recorded ${event.area}.${event.key} — ${STATE_YAML}`);
      return 0;
    }
    case "check": {
      // Deliberately does not retake a stale baseline: retaking inside a report
      // always yields "0 changes", which is exactly the drift it was asked about.
      const baseline = readBaseline() || ensureBaseline(false).baseline;
      const stale = baseline.image !== imageId();
      const inventory = buildInventory();
      const drift = computeDrift(baseline, inventory);
      if (flags.json) console.log(JSON.stringify({ drift, stale, baseline_image: baseline.image, image: imageId(), declared: currentState(), inventory, recipe: recipeDiscovery(undefined, inventory) }, null, 2));
      else if (stale) {
        console.log(
          `baseline describes ${baseline.image}, this machine is ${imageId()}.\n` +
          "Retake it with `oc-state baseline` (a bake does this at startup); the diff against a\n" +
          "different image would only describe the image, not what anyone changed.",
        );
      } else console.log(report(drift, currentState()));
      return 0;
    }
    case "software": {
      const subcommand = positionals[0];
      if (subcommand === "list" || subcommand === "discover") {
        const inventory = buildInventory();
        const discovery = recipeDiscovery(undefined, inventory);
        const result = { software: inventory.software, discovered: discovery.discovered, unresolved: discovery.unresolved };
        if (flags.json) console.log(JSON.stringify(result, null, 2));
        else for (const item of inventory.software) console.log(`${softwareIdentity(item)}@${item.version || "unknown"} (${item.source || "unknown"})`);
        return 0;
      }
      if (subcommand === "record-install") {
        const event = recordSoftwareInstall(flags);
        console.log(`recorded ${event.area}.${event.key} — ${STATE_YAML}`);
        return 0;
      }
      if (subcommand === "record-remove") {
        const event = recordSoftwareRemoval(flags);
        console.log(`recorded removal of ${event.area}.${event.key} — ${STATE_YAML}`);
        return 0;
      }
      console.error("usage: oc-state software list|discover|record-install|record-remove [--flags]");
      return 2;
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
    case "recipe": {
      const subcommand = positionals[0];
      if (subcommand === "export" || subcommand === "init") {
        exportRecipe();
        return 0;
      }
      if (subcommand === "export-directory") {
        if (!recipeInstallMetadata()) ensureRecipeDraft(flags.name || null);
        exportOperationalRecipe();
        return 0;
      }
      if (subcommand === "discover") {
        const result = recipeDiscovery();
        if (flags.json) console.log(JSON.stringify(result, null, 2));
        else {
          console.log(`${result.discovered.length} discovered capability(s) are not selected for sharing.`);
          for (const item of result.unresolved) console.log(`  ${item.identity || item.kind}: ${item.reason}`);
        }
        return 0;
      }
      if (subcommand === "select-software") {
        const event = recordSoftwareInstall({ ...flags, shareable: true, recipe_id: ensureRecipeDraft().id });
        console.log(`selected ${event.area}.${event.key} for recipe ${event.recipe_id}`);
        return 0;
      }
      if (subcommand === "select-file") {
        const event = selectRecipeFile(flags);
        console.log(`selected ${event.value.target} for recipe ${event.recipe_id}`);
        return 0;
      }
      if (subcommand === "status") {
        const installed = recipeInstallMetadata();
        if (flags.json) console.log(JSON.stringify(installed, null, 2));
        else if (installed) console.error(`installed recipe ${installed.id}`);
        else console.error("no operational recipe installed");
        return 0;
      }
      if (subcommand === "verify") {
        const manifest = verifyRecipeArchive();
        if (flags.json) console.log(JSON.stringify(manifest, null, 2));
        else console.error(`verified recipe ${manifest.id} (${manifest.entries.length} entries, ${manifest.artifacts.length} artifacts)`);
        return 0;
      }
      if (subcommand === "install" || subcommand === "update") {
        const manifest = installRecipe(0, subcommand);
        console.error(`${subcommand === "install" ? "installed" : "updated"} recipe ${manifest.id} into ${STATE_DIR}`);
        return 0;
      }
      if (subcommand === "functional-verify") {
        const result = functionalVerifyRecipe();
        if (flags.json) console.log(JSON.stringify(result, null, 2));
        else console.error(`verified installed functionality for recipe ${result.id}`);
        return 0;
      }
      if (subcommand === "diff") {
        const manifest = verifyRecipeArchive();
        const diff = diffRecipe(manifest);
        if (flags.json) console.log(JSON.stringify(diff, null, 2));
        else if (diff.clean) console.log("recipe is installed and current");
        else {
          if (diff.added.length) console.log(`add: ${diff.added.join(", ")}`);
          if (diff.changed.length) console.log(`change: ${diff.changed.join(", ")}`);
          if (diff.removed.length) console.log(`remove: ${diff.removed.join(", ")}`);
          if (diff.protected.length) console.log(`preserve personal state: ${diff.protected.join(", ")}`);
        }
        return 0;
      }
      console.error("usage: oc-state recipe init|install|update|export|export-directory|discover|select-software|select-file|status|verify|functional-verify|diff");
      return 2;
    }
    default:
      console.error("usage: oc-state record|check|baseline|show|software|export|import|recipe [--flags]");
      return 2;
  }
}

module.exports = {
  STATE_DIR, JOURNAL, STATE_YAML, BASELINE, BLOBS,
  append, readJournal, currentState, renderStateYaml, materialise,
  buildInventory, discoverSoftware, imageId, ensureBaseline, readBaseline, computeDrift, report,
  record, looksSecret, containsSecret, archiveMembers, exportState, archiveEntries, importState,
  recipeManifest, recipeEntries, validateRecipeManifest, exportRecipe, verifyRecipeArchive,
  exportOperationalRecipe, diffRecipe, installRecipe, functionalVerifyRecipe, recipeInstallMetadata,
  ensureRecipeDraft, recipeDiscovery, recordSoftwareInstall, recordSoftwareRemoval,
};

if (require.main === module) {
  try {
    process.exit(main());
  } catch (err) {
    console.error(`oc-state: ${err.message}`);
    process.exit(1);
  }
}
