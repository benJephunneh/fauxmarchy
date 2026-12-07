const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");

const SCRIPT = path.join(__dirname, "..", "state", "oc-state.js");

// PATH is emptied so pacman and systemctl are absent: the inventory is then
// deterministic, and the tests describe the journal and the diff rather than the
// host they happen to run on.
function sandbox() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oc-state-"));
  fs.mkdirSync(path.join(dir, ".config", "app"), { recursive: true });
  fs.writeFileSync(path.join(dir, ".config", "app", "conf.yml"), "a: 1\n");
  const env = {
    ...process.env,
    HOME: dir,
    FAUXMARCHY_STATE_DIR: path.join(dir, ".fauxmarchy"),
    PATH: "/nonexistent",
  };
  const run = (args, opts = {}) => {
    try {
      const out = execFileSync(process.execPath, [SCRIPT, ...args], {
        encoding: "utf8", input: opts.input, env: { ...env, ...(opts.env || {}) },
      });
      return { code: 0, out };
    } catch (err) {
      return { code: err.status ?? 1, out: `${err.stdout || ""}${err.stderr || ""}` };
    }
  };
  return { dir, env, run, stateDir: env.FAUXMARCHY_STATE_DIR };
}

test("state: a record without a why is refused", () => {
  const s = sandbox();
  const r = s.run(["record", "--area", "mail", "--key", "address", "--value", "a@b.to"]);
  assert.notEqual(r.code, 0);
  assert.match(r.out, /needs a why/);
  assert.equal(fs.existsSync(path.join(s.stateDir, "journal.jsonl")), false);
});

test("state: a credential value is refused, and the refusal says what to do instead", () => {
  const s = sandbox();
  const r = s.run([
    "record", "--area", "mail", "--key", "api_key", "--value", "am_1234567890abcdefghij",
    "--why", "needed to read the inbox",
  ]);
  assert.notEqual(r.code, 0);
  assert.match(r.out, /refusing to record this/);
  assert.match(r.out, /Name the credential instead/);
});

test("state: recording writes the journal and a readable view", () => {
  const s = sandbox();
  const r = s.run([
    "record", "--area", "model", "--key", "effort", "--value", "medium",
    "--why", "chosen in the config panel to keep spend down",
  ]);
  assert.equal(r.code, 0, r.out);

  const journal = fs.readFileSync(path.join(s.stateDir, "journal.jsonl"), "utf8")
    .trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(journal.length, 1);
  assert.equal(journal[0].why, "chosen in the config panel to keep spend down");

  const yaml = fs.readFileSync(path.join(s.stateDir, "state.yaml"), "utf8");
  assert.match(yaml, /model:/);
  assert.match(yaml, /value: "medium"/);
});

test("state: the later record for a key wins, and both stay in the journal", () => {
  const s = sandbox();
  const rec = (value) => s.run([
    "record", "--area", "model", "--key", "effort", "--value", value, "--why", `moved to ${value}`,
  ]);
  rec("medium");
  rec("high");

  const view = JSON.parse(s.run(["show", "--json"]).out);
  assert.equal(view.model.effort.value, "high");

  const journal = fs.readFileSync(path.join(s.stateDir, "journal.jsonl"), "utf8").trim().split("\n");
  assert.equal(journal.length, 2, "history is kept, not overwritten");
});

test("state: check is clean against a fresh baseline, and sees a config change", () => {
  const s = sandbox();
  assert.match(s.run(["check"]).out, /no drift/);

  fs.writeFileSync(path.join(s.dir, ".config", "app", "conf.yml"), "a: 2\n");
  const r = s.run(["check"]);
  assert.match(r.out, /1 change\(s\) since the baseline/);
  assert.match(r.out, /\.config\/app\/conf\.yml/);
});

test("state: a baseline from a different image is retaken by `baseline`, and journalled", () => {
  const s = sandbox();
  fs.mkdirSync(s.stateDir, { recursive: true });
  fs.writeFileSync(path.join(s.stateDir, "baseline.json"), JSON.stringify({
    taken_at: "2026-01-01T00:00:00Z",
    image: "omarchy-4.4.0-999-deadbeef",
    packages: ["old-package"],
    units: [],
    config: {},
  }));

  // A stale baseline no longer reports the old image's whole package list as
  // drift; it says so and waits to be retaken by a bake or by hand.
  assert.match(s.run(["check"]).out, /baseline describes omarchy-4\.4\.0-999-deadbeef/);

  const r = s.run(["baseline"]);
  assert.match(r.out, /baseline captured \(image changed\)/);

  const journal = fs.readFileSync(path.join(s.stateDir, "journal.jsonl"), "utf8").trim().split("\n")
    .map((l) => JSON.parse(l));
  const retake = journal.filter((e) => e.kind === "baseline").pop();
  assert.match(retake.why, /system image changed/);
});

// The image identity used to be a hash of the app bundle, which changes on every
// service deploy — so each deploy silently retook the baseline and erased the
// drift it exists to report. Only a bake may change this.
test("state: the image id comes from the bake stamp, not from deployable files", () => {
  const { imageId } = require("../state/oc-state");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "img-"));
  const stamp = path.join(dir, "image");
  fs.writeFileSync(stamp, "4.5.0 479 dcb401aabf1b\n");

  const first = imageId({ stampFile: stamp });
  assert.equal(first, "4.5.0-479-dcb401aabf1b");

  // A deploy replaces bundled files; the id must not move.
  fs.writeFileSync(path.join(dir, "interface-service.cjs"), "new bundle");
  assert.equal(imageId({ stampFile: stamp }), first);
});

// Retaking the baseline inside `check` always reported "no drift", which is the
// one thing a drift report must never say when there is drift.
test("state: check reports a stale baseline instead of silently retaking it", () => {
  const s = sandbox();
  fs.mkdirSync(s.stateDir, { recursive: true });
  const stale = { taken_at: "2026-01-01T00:00:00Z", image: "omarchy-4.4.0-1-abc123", packages: [], units: [], config: {} };
  fs.writeFileSync(path.join(s.stateDir, "baseline.json"), JSON.stringify(stale));

  const r = s.run(["check"]);
  assert.match(r.out, /baseline describes omarchy-4\.4\.0-1-abc123/);
  assert.match(r.out, /Retake it with `oc-state baseline`/);
  assert.doesNotMatch(r.out, /no drift/);

  const after = JSON.parse(fs.readFileSync(path.join(s.stateDir, "baseline.json"), "utf8"));
  assert.equal(after.image, "omarchy-4.4.0-1-abc123", "the report must not rewrite the baseline");
});

// A drift report that names a socket or a log on every boot is one nobody reads.
test("state: runtime files do not count as drift", () => {
  const s = sandbox();
  const cfg = path.join(s.dir, ".config");
  fs.mkdirSync(path.join(cfg, "ibus", "bus"), { recursive: true });
  fs.writeFileSync(path.join(cfg, "ibus", "bus", "machine-id-unix-0"), "addr");
  fs.writeFileSync(path.join(cfg, "app", "server.log"), "line");
  assert.equal(s.run(["baseline"]).code, 0);

  // Both regenerated by a running daemon: content moves, nothing was configured.
  fs.writeFileSync(path.join(cfg, "ibus", "bus", "machine-id-unix-0"), "addr2");
  fs.writeFileSync(path.join(cfg, "app", "server.log"), "line2");
  assert.match(s.run(["check"]).out, /no drift/);
});

test("state: export/import carries the manifest and blobs, but not recorded changes over", () => {
  const source = sandbox();
  assert.equal(source.run(["baseline"]).code, 0);
  const artifact = path.join(source.dir, "plugin.txt");
  fs.writeFileSync(artifact, "portable plugin bytes\n");
  assert.equal(source.run([
    "record", "--area", "plugins", "--key", "demo", "--value", "enabled",
    "--why", "kept for the fresh-machine restore", "--artifact", artifact,
  ]).code, 0);

  const archive = execFileSync(process.execPath, [SCRIPT, "export"], {
    env: { ...source.env, PATH: "/usr/bin:/bin" },
    maxBuffer: 4 * 1024 * 1024,
  });
  assert.ok(archive.length > 0, "export produced an archive");

  const restored = sandbox();
  const imported = restored.run(["import"], {
    env: { PATH: "/usr/bin:/bin" },
    input: archive,
  });
  assert.equal(imported.code, 0, imported.out);
  const view = JSON.parse(restored.run(["show", "--json"]).out);
  assert.equal(view.plugins.demo.value, "enabled");
  const event = JSON.parse(fs.readFileSync(path.join(restored.stateDir, "journal.jsonl"), "utf8")
    .trim().split("\n").find((line) => line.includes('"area":"plugins"')));
  assert.match(event.artifact, /^blob:sha256:[0-9a-f]{64}$/);
  assert.equal(fs.existsSync(path.join(restored.stateDir, "blobs", event.artifact.slice("blob:sha256:".length))), true);

  const refused = source.run(["import"], {
    env: { PATH: "/usr/bin:/bin" },
    input: archive,
  });
  assert.notEqual(refused.code, 0);
  assert.match(refused.out, /recorded changes/);
});

test("recipe: export contains only opted-in entries and verifies artifact digests", () => {
  const source = sandbox();
  assert.equal(source.run(["baseline"]).code, 0);
  const artifact = path.join(source.dir, "plugin.txt");
  fs.writeFileSync(artifact, "shareable plugin bytes\n");
  assert.equal(source.run([
    "record", "--area", "plugins", "--key", "demo", "--value", "enabled",
    "--why", "safe plugin for every agent", "--artifact", artifact, "--shareable",
  ]).code, 0);
  assert.equal(source.run([
    "record", "--area", "mail", "--key", "address", "--value", "private@example.test",
    "--why", "personal inbox address",
  ]).code, 0);

  const archive = execFileSync(process.execPath, [SCRIPT, "recipe", "export"], {
    env: { ...source.env, PATH: "/usr/bin:/bin" }, maxBuffer: 4 * 1024 * 1024,
  });
  const names = execFileSync("tar", ["--zstd", "--list", "--file=-"], { input: archive, encoding: "utf8" });
  assert.match(names, /recipe\.json/);
  assert.doesNotMatch(names, /journal\.jsonl|state\.yaml|baseline\.json/);

  const verified = source.run(["recipe", "verify", "--json"], { env: { PATH: "/usr/bin:/bin" }, input: archive });
  assert.equal(verified.code, 0, verified.out);
  const manifest = JSON.parse(verified.out);
  assert.equal(manifest.entries.length, 1);
  assert.equal(manifest.entries[0].area, "plugins");
  assert.equal(manifest.artifacts.length, 1);
});

test("recipe: install is idempotent and update preserves private state", () => {
  const source = sandbox();
  assert.equal(source.run(["baseline"]).code, 0);
  assert.equal(source.run([
    "record", "--area", "desktop", "--key", "theme", "--value", "tokyo",
    "--why", "shared desktop preference", "--shareable",
  ]).code, 0);
  const archive = execFileSync(process.execPath, [SCRIPT, "recipe", "export"], {
    env: { ...source.env, PATH: "/usr/bin:/bin" }, maxBuffer: 4 * 1024 * 1024,
  });

  const restored = sandbox();
  assert.equal(restored.run(["baseline"]).code, 0);
  let result = restored.run(["recipe", "install"], { env: { PATH: "/usr/bin:/bin" }, input: archive });
  assert.equal(result.code, 0, result.out);
  result = restored.run(["recipe", "install"], { env: { PATH: "/usr/bin:/bin" }, input: archive });
  assert.equal(result.code, 0, result.out);
  const journal = fs.readFileSync(path.join(restored.stateDir, "journal.jsonl"), "utf8")
    .trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(journal.filter((event) => event.area === "desktop" && event.key === "theme").length, 1);

  assert.equal(restored.run([
    "record", "--area", "mail", "--key", "address", "--value", "private@example.test",
    "--why", "personal state must survive recipe updates",
  ]).code, 0);
  const updatedSource = sandbox();
  assert.equal(updatedSource.run(["baseline"]).code, 0);
  assert.equal(updatedSource.run([
    "record", "--area", "desktop", "--key", "theme", "--value", "gruvbox",
    "--why", "updated shared desktop preference", "--shareable",
  ]).code, 0);
  const updatedArchive = execFileSync(process.execPath, [SCRIPT, "recipe", "export"], {
    env: { ...updatedSource.env, PATH: "/usr/bin:/bin" }, maxBuffer: 4 * 1024 * 1024,
  });
  result = restored.run(["recipe", "update"], { env: { PATH: "/usr/bin:/bin" }, input: updatedArchive });
  assert.equal(result.code, 0, result.out);
  const state = JSON.parse(restored.run(["show", "--json"]).out);
  assert.equal(state.desktop.theme.value, "gruvbox");
  assert.equal(state.mail.address.value, "private@example.test");
});

test("state: private import stages on the state filesystem, not /tmp", () => {
  const source = sandbox();
  assert.equal(source.run(["baseline"]).code, 0);
  const archive = execFileSync(process.execPath, [SCRIPT, "export"], {
    env: { ...source.env, PATH: "/usr/bin:/bin" }, maxBuffer: 4 * 1024 * 1024,
  });
  const restored = sandbox();
  const imported = restored.run(["import"], {
    env: { PATH: "/usr/bin:/bin", TMPDIR: "/dev/shm" }, input: archive,
  });
  assert.equal(imported.code, 0, imported.out);
  assert.equal(fs.existsSync(path.join(restored.stateDir, "state.yaml")), true);
});

test("state: a concurrent import is refused without touching the existing manifest", () => {
  const source = sandbox();
  assert.equal(source.run(["baseline"]).code, 0);
  const archive = execFileSync(process.execPath, [SCRIPT, "export"], {
    env: { ...source.env, PATH: "/usr/bin:/bin" }, maxBuffer: 4 * 1024 * 1024,
  });
  const lock = path.join(path.dirname(source.stateDir), ".oc-state-import.lock");
  fs.writeFileSync(lock, JSON.stringify({ pid: process.pid }));
  try {
    const refused = source.run(["import"], { env: { PATH: "/usr/bin:/bin" }, input: archive });
    assert.notEqual(refused.code, 0);
    assert.match(refused.out, /another state import is in progress/);
    assert.equal(fs.existsSync(path.join(source.stateDir, "journal.jsonl")), true);
  } finally {
    fs.rmSync(lock, { force: true });
  }
});
