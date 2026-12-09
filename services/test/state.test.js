const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const { execFileSync, spawn } = require("node:child_process");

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

function operationalArchive(content = "portable configuration\n", verifyCommand = "test \"$(cat ~/.config/portable/config.txt)\" = \"portable configuration\"", extraChecks = []) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "recipe-dir-"));
  fs.mkdirSync(path.join(dir, "configuration", "portable"), { recursive: true });
  const payload = path.join(dir, "configuration", "portable", "config.txt");
  fs.writeFileSync(payload, content);
  const hash = crypto.createHash("sha256").update(fs.readFileSync(payload)).digest("hex");
  fs.writeFileSync(path.join(dir, "recipe.json"), JSON.stringify({
    format: "fauxmarchy-shareable-recipe",
    version: 2,
    id: "example.portable-agent",
    name: "Portable example",
    entries: [],
    artifacts: [],
    dependencies: [],
    files: {
      configuration: [{ source: "configuration/portable/config.txt", target: "~/.config/portable/config.txt", sha256: hash, mode: 0o644 }],
      skills: [], integrations: [], artifacts: [],
    },
    verify: [{ name: "config", command: verifyCommand }, ...extraChecks],
  }, null, 2));
  return execFileSync("tar", ["--zstd", "--create", "--file=-", "--sort=name", "--directory", dir, "recipe.json", "configuration/portable/config.txt"], {
    env: { ...process.env, PATH: "/usr/bin:/bin" },
  });
}

function operationalManifestArchive(manifest) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "recipe-manifest-"));
  const members = ["recipe.json"];
  fs.writeFileSync(path.join(dir, "recipe.json"), JSON.stringify(manifest, null, 2));
  for (const kind of ["configuration", "skills", "integrations", "artifacts"]) {
    for (const file of manifest.files?.[kind] || []) {
      const target = path.join(dir, file.source);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, file.content || "");
      delete file.content;
      members.push(file.source);
    }
  }
  return execFileSync("tar", ["--zstd", "--create", "--file=-", "--sort=name", "--directory", dir, ...members], {
    env: { ...process.env, PATH: "/usr/bin:/bin" },
  });
}

function runConcurrent(s, args) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [SCRIPT, ...args], { env: { ...s.env, PATH: "/usr/bin:/bin" }, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    child.stdout.on("data", (chunk) => { output += chunk; });
    child.stderr.on("data", (chunk) => { output += chunk; });
    child.on("close", (code) => resolve({ code, output }));
  });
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

test("state: inventory discovers package-manager and home-volume software with provenance", () => {
  const { buildInventory, computeDrift } = require("../state/oc-state");
  const homeTool = { manager: "home", name: "~/.local/bin/custom-tool", version: null, scope: "home", source: "~/.local/bin/custom-tool", verification: "test -x ~/.local/bin/custom-tool", reconstructable: false };
  const baseline = buildInventory({ packages: "", units: "", pacman: "base 1.0-1\n", flatpak: "", npm: "{}", homeExecutables: [] });
  const now = buildInventory({ packages: "base\nextra", units: "", pacman: "base 1.0-1\nextra 2.0-1\n", flatpak: "org.example.App\t5\tflathub", npm: '{"dependencies":{"demo":{"version":"3.0.0"}}}', homeExecutables: [homeTool] });
  assert.ok(now.software.some((item) => item.manager === "pacman" && item.name === "extra" && item.version === "2.0-1"));
  assert.ok(now.software.some((item) => item.manager === "flatpak" && item.source === "flathub" && item.scope === "user"));
  assert.ok(now.software.some((item) => item.manager === "npm" && item.scope === "home"));
  assert.ok(now.software.some((item) => item.manager === "home" && item.reconstructable === false));
  const drift = computeDrift(baseline, now);
  assert.ok(drift.software.added.some((item) => item.name === "extra"));
  assert.ok(drift.software.added.some((item) => item.manager === "home"));
  const legacyBaseline = { packages: ["base"], units: [], config: {}, image: "test-image" };
  const legacyNow = buildInventory({
    packages: "base\nextra", units: "", pacman: "base 1.0-1\nextra 2.0-1\ntransitive 9.0-1\n",
    flatpak: "", npm: "{}", homeExecutables: [],
  });
  const legacyDrift = computeDrift(legacyBaseline, legacyNow);
  assert.deepEqual(legacyDrift.software.added.filter((item) => item.manager === "pacman").map((item) => item.name), ["extra"]);
});

test("recipe: legacy shareable journal entries survive first operational draft export", () => {
  const source = sandbox();
  assert.equal(source.run(["baseline"]).code, 0);
  assert.equal(source.run(["record", "--area", "desktop", "--key", "theme", "--value", "matte", "--why", "the shared desktop uses the matte theme", "--shareable"]).code, 0);
  const archive = execFileSync(process.execPath, [SCRIPT, "recipe", "export-directory", "--name", "legacy-developed"], {
    env: { ...source.env, PATH: "/usr/bin:/bin" }, maxBuffer: 4 * 1024 * 1024,
  });
  const extracted = fs.mkdtempSync(path.join(os.tmpdir(), "oc-state-legacy-export-"));
  execFileSync("tar", ["--zstd", "--extract", "--file=-", "--directory", extracted], { input: archive });
  const manifest = JSON.parse(fs.readFileSync(path.join(extracted, "recipe.json"), "utf8"));
  assert.equal(manifest.name, "legacy-developed");
  assert.equal(manifest.entries[0].key, "theme");
});

test("recipe: an ordinary agent exports selected software and files without unselected discovery", () => {
  const source = sandbox();
  const fakeBin = fs.mkdtempSync(path.join(os.tmpdir(), "oc-state-tools-"));
  const marker = path.join(fakeBin, "installed");
  fs.writeFileSync(path.join(fakeBin, "pacman"), `#!/bin/sh
if [ "$1" = "-Qqe" ]; then
  [ -f "$FAKE_PACMAN_STATE" ] && printf 'demo\\nextra\\n'
  exit 0
fi
if [ "$1" = "-Q" ] && [ -z "$2" ]; then
  [ -f "$FAKE_PACMAN_STATE" ] && printf 'demo 1.2-1\\nextra 3.4-1\\n'
  exit 0
fi
if [ "$1" = "-Q" ]; then
  [ -f "$FAKE_PACMAN_STATE" ] || exit 0
  [ "$2" = "demo" ] && printf 'demo 1.2-1\\n'
  [ "$2" = "extra" ] && printf 'extra 3.4-1\\n'
  exit 0
fi
if [ "$1" = "-Qi" ]; then
  printf 'Name            : %s\\nVersion         : %s\\nRepository      : core\\n' "$2" "$([ "$2" = demo ] && echo 1.2-1 || echo 3.4-1)"
  exit 0
fi
if [ "$1" = "-S" ]; then exit 0; fi
exit 0
`);
  fs.writeFileSync(path.join(fakeBin, "sudo"), "#!/bin/sh\nshift 0\nexec \"$@\"\n");
  fs.writeFileSync(path.join(fakeBin, "npm"), "#!/bin/sh\nprintf '{}'\n");
  for (const file of ["pacman", "sudo", "npm"]) fs.chmodSync(path.join(fakeBin, file), 0o755);
  const env = { PATH: `${fakeBin}:/usr/bin:/bin`, FAKE_PACMAN_STATE: marker };

  assert.equal(source.run(["baseline"], { env }).code, 0);
  fs.writeFileSync(marker, "installed\n");
  fs.mkdirSync(path.join(source.dir, ".agents", "skills", "demo"), { recursive: true });
  fs.writeFileSync(path.join(source.dir, ".agents", "skills", "demo", "SKILL.md"), "# demo skill\n");
  fs.mkdirSync(path.join(source.dir, ".config", "portable"), { recursive: true });
  fs.writeFileSync(path.join(source.dir, ".config", "portable", "config.toml"), "enabled = true\n");
  fs.mkdirSync(path.join(source.dir, ".codex"), { recursive: true });
  fs.writeFileSync(path.join(source.dir, ".codex", "auth.json"), "synthetic-secret\n");

  let result = source.run(["recipe", "select-software", "--manager", "pacman", "--name", "demo", "--why", "the selected tool is required by the shared agent workflow"], { env });
  assert.equal(result.code, 0, result.out);
  result = source.run(["recipe", "select-file", "--kind", "skills", "--target", "~/.agents/skills/demo/SKILL.md", "--why", "the shared agent needs this reusable skill"], { env });
  assert.equal(result.code, 0, result.out);
  result = source.run(["recipe", "select-file", "--kind", "configuration", "--target", "~/.config/portable/config.toml", "--why", "the shared agent uses this setting"], { env });
  assert.equal(result.code, 0, result.out);
  result = source.run(["recipe", "select-file", "--kind", "configuration", "--target", "~/.codex/auth.json", "--why", "must never share credentials"], { env });
  assert.notEqual(result.code, 0);
  assert.match(result.out, /private or credential/);

  const archive = execFileSync(process.execPath, [SCRIPT, "recipe", "export-directory", "--name", "Developed agent"], {
    env: { ...source.env, ...env }, maxBuffer: 4 * 1024 * 1024,
  });
  const extracted = fs.mkdtempSync(path.join(os.tmpdir(), "oc-state-exported-"));
  execFileSync("tar", ["--zstd", "--extract", "--file=-", "--directory", extracted], { input: archive });
  const manifest = JSON.parse(fs.readFileSync(path.join(extracted, "recipe.json"), "utf8"));
  assert.equal(manifest.version, 2);
  assert.equal(manifest.name, "Developed agent");
  assert.equal(manifest.dependencies[0].name, "demo");
  assert.equal(manifest.dependencies[0].version, "1.2-1");
  assert.equal(manifest.dependencies[0].source, "core");
  assert.ok(manifest.files.skills.some((file) => file.target === "~/.agents/skills/demo/SKILL.md"));
  assert.ok(manifest.files.configuration.some((file) => file.target === "~/.config/portable/config.toml"));
  assert.equal(Object.hasOwn(manifest, "discovered"), false);
  assert.doesNotMatch(JSON.stringify(manifest), /extra|synthetic-secret|auth\.json/);

  fs.rmSync(marker);
  result = source.run(["software", "record-remove", "--manager", "pacman", "--name", "demo", "--why", "the experimental tool was removed from this agent"], { env });
  assert.equal(result.code, 0, result.out);
  assert.match(fs.readFileSync(path.join(source.stateDir, "journal.jsonl"), "utf8"), /\"kind\":\"remove\"/);
  fs.writeFileSync(marker, "installed\n");

  const target = sandbox();
  assert.equal(target.run(["baseline"], { env }).code, 0);
  result = target.run(["recipe", "install"], { env, input: archive });
  assert.equal(result.code, 0, result.out);
  assert.equal(fs.readFileSync(path.join(target.dir, ".config", "portable", "config.toml"), "utf8"), "enabled = true\n");
  assert.equal(fs.readFileSync(path.join(target.dir, ".agents", "skills", "demo", "SKILL.md"), "utf8"), "# demo skill\n");
  fs.writeFileSync(path.join(target.dir, "personal.txt"), "keep me\n");

  fs.writeFileSync(path.join(source.dir, ".config", "portable", "config.toml"), "enabled = false\n");
  result = source.run(["recipe", "select-file", "--kind", "configuration", "--target", "~/.config/portable/config.toml", "--why", "the shared setting was deliberately revised"], { env });
  assert.equal(result.code, 0, result.out);
  const updated = execFileSync(process.execPath, [SCRIPT, "recipe", "export-directory"], {
    env: { ...source.env, ...env }, maxBuffer: 4 * 1024 * 1024,
  });
  result = target.run(["recipe", "update"], { env, input: updated });
  assert.equal(result.code, 0, result.out);
  assert.equal(fs.readFileSync(path.join(target.dir, ".config", "portable", "config.toml"), "utf8"), "enabled = false\n");
  assert.equal(fs.readFileSync(path.join(target.dir, "personal.txt"), "utf8"), "keep me\n");
  assert.equal(fs.existsSync(path.join(target.dir, ".codex", "auth.json")), false);
});

test("recipe: a developed export retains capabilities, refreshes versions, and honors removals", () => {
  const source = sandbox();
  const sourceTools = fs.mkdtempSync(path.join(os.tmpdir(), "oc-state-pacman-"));
  const sourcePackages = path.join(sourceTools, "packages");
  fs.writeFileSync(sourcePackages, "base 1.0-1\n");
  fs.writeFileSync(path.join(sourceTools, "pacman"), `#!/bin/sh
if [ "$1" = "-Qqe" ]; then awk '{print $1}' "$FAKE_PACMAN_STATE"; exit 0; fi
if [ "$1" = "-Q" ] && [ -z "$2" ]; then cat "$FAKE_PACMAN_STATE"; exit 0; fi
if [ "$1" = "-Q" ]; then awk -v name="$2" '$1 == name { print; found=1 } END { exit found ? 0 : 1 }' "$FAKE_PACMAN_STATE"; exit $?; fi
if [ "$1" = "-Qi" ]; then awk -v name="$2" '$1 == name { print "Name : " $1; print "Version : " $2; print "Repository : core"; found=1 } END { exit found ? 0 : 1 }' "$FAKE_PACMAN_STATE"; exit $?; fi
exit 0
`);
  fs.writeFileSync(path.join(sourceTools, "sudo"), "#!/bin/sh\nexec \"$@\"\n");
  fs.writeFileSync(path.join(sourceTools, "npm"), "#!/bin/sh\nprintf '{}'");
  for (const file of ["pacman", "sudo", "npm"]) fs.chmodSync(path.join(sourceTools, file), 0o755);
  const env = { PATH: `${sourceTools}:/usr/bin:/bin`, FAKE_PACMAN_STATE: sourcePackages };

  assert.equal(source.run(["baseline"], { env }).code, 0);
  fs.writeFileSync(sourcePackages, "base 1.0-1\ndemo 1.2-1\nextra 2.0-1\n");
  let result = source.run(["recipe", "select-software", "--manager", "pacman", "--name", "demo", "--why", "the retained tool is required", "--verify", "test -f \"$HOME/custom-demo-check\""], { env });
  assert.equal(result.code, 0, result.out);
  const first = execFileSync(process.execPath, [SCRIPT, "recipe", "export-directory"], { env: { ...source.env, ...env }, maxBuffer: 4 * 1024 * 1024 });

  const target = sandbox();
  const targetTools = fs.mkdtempSync(path.join(os.tmpdir(), "oc-state-pacman-target-"));
  const targetPackages = path.join(targetTools, "packages");
  fs.copyFileSync(sourcePackages, targetPackages);
  for (const file of ["pacman", "sudo", "npm"]) fs.copyFileSync(path.join(sourceTools, file), path.join(targetTools, file));
  for (const file of ["pacman", "sudo", "npm"]) fs.chmodSync(path.join(targetTools, file), 0o755);
  const targetEnv = { PATH: `${targetTools}:/usr/bin:/bin`, FAKE_PACMAN_STATE: targetPackages };
  assert.equal(target.run(["baseline"], { env: targetEnv }).code, 0);
  fs.writeFileSync(path.join(target.dir, "custom-demo-check"), "present\n");
  result = target.run(["recipe", "install"], { env: targetEnv, input: first });
  assert.equal(result.code, 0, result.out);

  result = target.run(["recipe", "select-software", "--manager", "pacman", "--name", "extra", "--why", "the newly developed tool is also required"], { env: targetEnv });
  assert.equal(result.code, 0, result.out);
  fs.writeFileSync(targetPackages, "base 1.0-1\ndemo 1.3-1\nextra 2.0-1\n");
  let second = execFileSync(process.execPath, [SCRIPT, "recipe", "export-directory"], { env: { ...target.env, ...targetEnv }, maxBuffer: 4 * 1024 * 1024 });
  let exported = fs.mkdtempSync(path.join(os.tmpdir(), "oc-state-reconciled-"));
  execFileSync("tar", ["--zstd", "--extract", "--file=-", "--directory", exported], { input: second });
  let manifest = JSON.parse(fs.readFileSync(path.join(exported, "recipe.json"), "utf8"));
  assert.deepEqual(manifest.dependencies.map((dependency) => [dependency.name, dependency.version]), [["demo", "1.3-1"], ["extra", "2.0-1"]]);
  assert.ok(manifest.verify.some((check) => check.name === "software.pacman.demo" && check.command === "test -f \"$HOME/custom-demo-check\""));

  fs.writeFileSync(targetPackages, "base 1.0-1\nextra 2.0-1\n");
  result = target.run(["software", "record-remove", "--manager", "pacman", "--name", "demo", "--why", "the experimental tool was deliberately removed"], { env: targetEnv });
  assert.equal(result.code, 0, result.out);
  second = execFileSync(process.execPath, [SCRIPT, "recipe", "export-directory"], { env: { ...target.env, ...targetEnv }, maxBuffer: 4 * 1024 * 1024 });
  exported = fs.mkdtempSync(path.join(os.tmpdir(), "oc-state-reconciled-removed-"));
  execFileSync("tar", ["--zstd", "--extract", "--file=-", "--directory", exported], { input: second });
  manifest = JSON.parse(fs.readFileSync(path.join(exported, "recipe.json"), "utf8"));
  assert.deepEqual(manifest.dependencies.map((dependency) => dependency.name), ["extra"]);
  assert.doesNotMatch(JSON.stringify(manifest), /demo|pacman -Q demo/);

  fs.writeFileSync(targetPackages, "base 1.0-1\ndemo 1.4-1\nextra 2.0-1\n");
  result = target.run(["recipe", "select-software", "--manager", "pacman", "--name", "demo", "--why", "the removed tool was deliberately restored", "--verify", "test -f \"$HOME/custom-demo-check\""], { env: targetEnv });
  assert.equal(result.code, 0, result.out);
  second = execFileSync(process.execPath, [SCRIPT, "recipe", "export-directory"], { env: { ...target.env, ...targetEnv }, maxBuffer: 4 * 1024 * 1024 });
  exported = fs.mkdtempSync(path.join(os.tmpdir(), "oc-state-reconciled-reinstalled-"));
  execFileSync("tar", ["--zstd", "--extract", "--file=-", "--directory", exported], { input: second });
  manifest = JSON.parse(fs.readFileSync(path.join(exported, "recipe.json"), "utf8"));
  assert.deepEqual(manifest.dependencies.map((dependency) => [dependency.name, dependency.version]), [["demo", "1.4-1"], ["extra", "2.0-1"]]);
  assert.ok(manifest.verify.some((check) => check.name === "software.pacman.demo" && check.command === "test -f \"$HOME/custom-demo-check\""));
});

test("recipe: user-scoped npm and Flatpak dependencies do not escalate", () => {
  const target = sandbox();
  const tools = fs.mkdtempSync(path.join(os.tmpdir(), "oc-state-user-tools-"));
  const npmMarker = path.join(tools, "npm-installed");
  const npmLog = path.join(tools, "npm.log");
  const flatpakMarker = path.join(tools, "flatpak-installed");
  const sudoMarker = path.join(tools, "sudo-used");
  fs.writeFileSync(path.join(tools, "npm"), `#!/bin/sh
if [ "$1" = "--prefix" ]; then shift 2; fi
case "$1" in
  list) if [ -f "$NPM_MARKER" ]; then printf '{"dependencies":{"demo":{"version":"1.2.3"}}}'; else printf '{}'; fi ;;
  install) printf '%s\\n' "$*" > "$NPM_LOG"; touch "$NPM_MARKER" ;;
esac
`);
  fs.writeFileSync(path.join(tools, "flatpak"), `#!/bin/sh
if [ "$1" = "--user" ] && [ "$2" = "info" ]; then
  if [ -f "$FLATPAK_MARKER" ]; then printf '4.5'; exit 0; else exit 1; fi
fi
if [ "$1" = "install" ] && [ "$2" = "--user" ]; then touch "$FLATPAK_MARKER"; exit 0; fi
exit 1
`);
  fs.writeFileSync(path.join(tools, "sudo"), `#!/bin/sh\ntouch "$SUDO_MARKER"\nexit 1\n`);
  for (const file of ["npm", "flatpak", "sudo"]) fs.chmodSync(path.join(tools, file), 0o755);
  const env = {
    PATH: `${tools}:/usr/bin:/bin`, NPM_MARKER: npmMarker, NPM_LOG: npmLog,
    FLATPAK_MARKER: flatpakMarker, SUDO_MARKER: sudoMarker,
  };
  const manifest = {
    format: "fauxmarchy-shareable-recipe", version: 2, id: "scope.recipe", name: "Scope recipe", entries: [], artifacts: [],
    dependencies: [
      { manager: "npm", name: "demo", version: "1.2.3", scope: "home", source: "npm-registry", prefix: "~/.local" },
      { manager: "flatpak", name: "org.example.App", version: "4.5", scope: "user", source: "flathub" },
    ],
    files: { configuration: [], skills: [], integrations: [], artifacts: [] }, verify: [],
  };
  assert.equal(target.run(["baseline"], { env }).code, 0);
  const archive = operationalManifestArchive(manifest);
  const result = target.run(["recipe", "install"], { env, input: archive });
  assert.equal(result.code, 0, result.out);
  assert.match(fs.readFileSync(npmLog, "utf8"), /install --global/);
  assert.equal(fs.existsSync(sudoMarker), false);
});

test("recipe: an absent user-scoped package never falls back to its system counterpart", () => {
  const tools = fs.mkdtempSync(path.join(os.tmpdir(), "oc-state-flatpak-scope-fallback-"));
  const userMarker = path.join(tools, "user-installed");
  const systemMarker = path.join(tools, "system-installed");
  fs.writeFileSync(path.join(tools, "pacman"), "#!/bin/sh\nexit 0\n");
  fs.writeFileSync(path.join(tools, "npm"), "#!/bin/sh\nprintf '{}'\n");
  fs.writeFileSync(path.join(tools, "flatpak"), `#!/bin/sh
if [ "$1" = "--user" ] && [ "$2" = "list" ]; then
  if [ -f "$USER_MARKER" ]; then printf 'org.example.App\\t1.0\\tflathub\\n'; fi
  exit 0
fi
if [ "$1" = "--system" ] && [ "$2" = "list" ]; then
  if [ -f "$SYSTEM_MARKER" ]; then printf 'org.example.App\\t2.0\\tflathub\\n'; fi
  exit 0
fi
if [ "$2" = "info" ] && [ "$3" = "--show-version" ]; then
  if [ "$1" = "--user" ] && [ -f "$USER_MARKER" ]; then printf '1.0'; exit 0; fi
  if [ "$1" = "--system" ] && [ -f "$SYSTEM_MARKER" ]; then printf '2.0'; exit 0; fi
fi
exit 1
`);
  for (const file of ["pacman", "npm", "flatpak"]) fs.chmodSync(path.join(tools, file), 0o755);
  const env = { PATH: `${tools}:/usr/bin:/bin`, USER_MARKER: userMarker, SYSTEM_MARKER: systemMarker };

  const source = sandbox();
  assert.equal(source.run(["baseline"], { env }).code, 0);
  fs.writeFileSync(userMarker, "installed\n");
  fs.writeFileSync(systemMarker, "installed\n");
  let result = source.run(["recipe", "select-software", "--manager", "flatpak", "--name", "org.example.App", "--scope", "user", "--why", "the user installation is selected"], { env });
  assert.equal(result.code, 0, result.out);
  fs.rmSync(userMarker);
  result = source.run(["software", "record-remove", "--manager", "flatpak", "--name", "org.example.App", "--why", "the user installation was removed"], { env });
  assert.equal(result.code, 0, result.out);

  const target = sandbox();
  fs.writeFileSync(userMarker, "installed\n");
  const manifest = {
    format: "fauxmarchy-shareable-recipe", version: 2, id: "scope-fallback.recipe", name: "Scope fallback", entries: [], artifacts: [],
    dependencies: [{ manager: "flatpak", name: "org.example.App", version: "1.0", scope: "user", source: "flathub" }],
    files: { configuration: [], skills: [], integrations: [], artifacts: [] }, verify: [],
  };
  assert.equal(target.run(["baseline"], { env }).code, 0);
  result = target.run(["recipe", "install"], { env, input: operationalManifestArchive(manifest) });
  assert.equal(result.code, 0, result.out);
  fs.rmSync(userMarker);
  const exported = execFileSync(process.execPath, [SCRIPT, "recipe", "export-directory"], {
    env: { ...target.env, ...env }, maxBuffer: 4 * 1024 * 1024,
  });
  const extracted = fs.mkdtempSync(path.join(os.tmpdir(), "oc-state-flatpak-scope-fallback-export-"));
  execFileSync("tar", ["--zstd", "--extract", "--file=-", "--directory", extracted], { input: exported });
  const exportedManifest = JSON.parse(fs.readFileSync(path.join(extracted, "recipe.json"), "utf8"));
  assert.equal(exportedManifest.dependencies.some((dependency) => dependency.name === "org.example.App"), false);
  assert.ok(exportedManifest.unresolved.some((item) => item.identity === "flatpak:org.example.App:user"));
});

test("recipe: a non-default home npm prefix survives export, install, update, and functional verification", () => {
  const source = sandbox();
  const tools = fs.mkdtempSync(path.join(os.tmpdir(), "oc-state-npm-prefix-"));
  const marker = path.join(tools, "npm-installed");
  const log = path.join(tools, "npm.log");
  fs.writeFileSync(path.join(tools, "pacman"), "#!/bin/sh\nexit 0\n");
  fs.writeFileSync(path.join(tools, "flatpak"), "#!/bin/sh\nexit 0\n");
  fs.writeFileSync(path.join(tools, "npm"), `#!/bin/sh
if [ "$1" = "root" ]; then printf '%s/.npm-global/lib/node_modules' "$HOME"; exit 0; fi
original="$*"
if [ "$1" = "--prefix" ]; then shift 2; fi
case "$1" in
  list) if [ -f "$NPM_MARKER" ]; then printf '{"dependencies":{"prefix-demo":{"version":"2.3.4"}}}'; else printf '{}'; fi ;;
  install) printf '%s\\n' "$original" >> "$NPM_LOG"; touch "$NPM_MARKER" ;;
esac
`);
  for (const file of ["pacman", "flatpak", "npm"]) fs.chmodSync(path.join(tools, file), 0o755);
  const env = { PATH: `${tools}:/usr/bin:/bin`, NPM_MARKER: marker, NPM_LOG: log };

  assert.equal(source.run(["baseline"], { env }).code, 0);
  fs.writeFileSync(marker, "installed\n");
  let result = source.run(["recipe", "select-software", "--manager", "npm", "--name", "prefix-demo", "--why", "the user-local package is required by the shared workflow"], { env });
  assert.equal(result.code, 0, result.out);
  const archive = execFileSync(process.execPath, [SCRIPT, "recipe", "export-directory"], { env: { ...source.env, ...env }, maxBuffer: 4 * 1024 * 1024 });
  const extracted = fs.mkdtempSync(path.join(os.tmpdir(), "oc-state-npm-prefix-export-"));
  execFileSync("tar", ["--zstd", "--extract", "--file=-", "--directory", extracted], { input: archive });
  const manifest = JSON.parse(fs.readFileSync(path.join(extracted, "recipe.json"), "utf8"));
  assert.equal(manifest.dependencies[0].prefix, "~/.npm-global");
  assert.match(manifest.dependencies[0].verify, /--prefix \"\$HOME\/.npm-global\"/);

  const target = sandbox();
  fs.rmSync(marker);
  assert.equal(target.run(["baseline"], { env }).code, 0);
  result = target.run(["recipe", "install"], { env, input: archive });
  assert.equal(result.code, 0, result.out);
  assert.match(fs.readFileSync(log, "utf8"), /--prefix .*\.npm-global install --global/);
  result = target.run(["recipe", "functional-verify", "--json"], { env, input: archive });
  assert.equal(result.code, 0, result.out);
  const installs = fs.readFileSync(log, "utf8").trim().split("\n").length;
  result = target.run(["recipe", "update"], { env, input: archive });
  assert.equal(result.code, 0, result.out);
  assert.equal(fs.readFileSync(log, "utf8").trim().split("\n").length, installs, "an update must not reinstall an already resolved package");
});

test("recipe: package journal identities include installation scope", () => {
  const source = sandbox();
  const tools = fs.mkdtempSync(path.join(os.tmpdir(), "oc-state-scoped-flatpak-"));
  const userMarker = path.join(tools, "user-installed");
  const systemMarker = path.join(tools, "system-installed");
  fs.writeFileSync(path.join(tools, "pacman"), "#!/bin/sh\nexit 0\n");
  fs.writeFileSync(path.join(tools, "npm"), "#!/bin/sh\nprintf '{}'\n");
  fs.writeFileSync(path.join(tools, "flatpak"), `#!/bin/sh
if [ "$1" = "--user" ] && [ "$2" = "list" ]; then
  if [ -f "$USER_MARKER" ]; then printf 'org.example.App\\t1.0\\tflathub\\n'; fi
  exit 0
fi
if [ "$1" = "--system" ] && [ "$2" = "list" ]; then
  if [ -f "$SYSTEM_MARKER" ]; then printf 'org.example.App\\t2.0\\tflathub\\n'; fi
  exit 0
fi
exit 0
`);
  for (const file of ["pacman", "npm", "flatpak"]) fs.chmodSync(path.join(tools, file), 0o755);
  const env = {
    PATH: `${tools}:/usr/bin:/bin`, USER_MARKER: userMarker, SYSTEM_MARKER: systemMarker,
  };
  assert.equal(source.run(["baseline"], { env }).code, 0);
  fs.writeFileSync(userMarker, "installed\n");
  fs.writeFileSync(systemMarker, "installed\n");
  let result = source.run(["recipe", "select-software", "--manager", "flatpak", "--name", "org.example.App", "--scope", "system", "--why", "the system installation is required by the shared workflow"], { env });
  assert.equal(result.code, 0, result.out);
  fs.rmSync(userMarker);
  result = source.run(["software", "record-remove", "--manager", "flatpak", "--name", "org.example.App", "--scope", "user", "--why", "the absent user installation was deliberately removed"], { env });
  assert.equal(result.code, 0, result.out);
  let state = JSON.parse(source.run(["show", "--json"], { env }).out);
  let remaining = Object.values(state.software || {}).filter((entry) => entry.value.name === "org.example.App");
  assert.deepEqual(remaining.map((entry) => entry.value.scope), ["system"]);
  let archive = execFileSync(process.execPath, [SCRIPT, "recipe", "export-directory"], { env: { ...source.env, ...env }, maxBuffer: 4 * 1024 * 1024 });
  let extracted = fs.mkdtempSync(path.join(os.tmpdir(), "oc-state-scoped-unrecorded-user-"));
  execFileSync("tar", ["--zstd", "--extract", "--file=-", "--directory", extracted], { input: archive });
  let manifest = JSON.parse(fs.readFileSync(path.join(extracted, "recipe.json"), "utf8"));
  assert.deepEqual(manifest.dependencies.map((dependency) => dependency.scope), ["system"]);

  fs.writeFileSync(userMarker, "installed\n");
  for (const scope of ["user", "system"]) {
    result = source.run(["recipe", "select-software", "--manager", "flatpak", "--name", "org.example.App", "--scope", scope, "--why", `${scope} installation is required by the shared workflow`], { env });
    assert.equal(result.code, 0, result.out);
  }
  state = JSON.parse(source.run(["show", "--json"], { env }).out);
  const selected = Object.entries(state.software || {}).filter(([, entry]) => entry.value.name === "org.example.App");
  assert.equal(selected.length, 2);
  assert.notEqual(selected[0][0], selected[1][0]);
  archive = execFileSync(process.execPath, [SCRIPT, "recipe", "export-directory"], { env: { ...source.env, ...env }, maxBuffer: 4 * 1024 * 1024 });
  extracted = fs.mkdtempSync(path.join(os.tmpdir(), "oc-state-scoped-export-"));
  execFileSync("tar", ["--zstd", "--extract", "--file=-", "--directory", extracted], { input: archive });
  manifest = JSON.parse(fs.readFileSync(path.join(extracted, "recipe.json"), "utf8"));
  assert.deepEqual(manifest.dependencies.map((dependency) => [dependency.scope, dependency.version]), [["system", "2.0"], ["user", "1.0"]]);

  fs.rmSync(userMarker);
  result = source.run(["software", "record-remove", "--manager", "flatpak", "--name", "org.example.App", "--scope", "user", "--why", "the user installation was deliberately removed"], { env });
  assert.equal(result.code, 0, result.out);
  archive = execFileSync(process.execPath, [SCRIPT, "recipe", "export-directory"], { env: { ...source.env, ...env }, maxBuffer: 4 * 1024 * 1024 });
  extracted = fs.mkdtempSync(path.join(os.tmpdir(), "oc-state-scoped-removed-"));
  execFileSync("tar", ["--zstd", "--extract", "--file=-", "--directory", extracted], { input: archive });
  manifest = JSON.parse(fs.readFileSync(path.join(extracted, "recipe.json"), "utf8"));
  assert.deepEqual(manifest.dependencies.map((dependency) => dependency.scope), ["system"]);

  fs.writeFileSync(userMarker, "installed\n");
  result = source.run(["recipe", "select-software", "--manager", "flatpak", "--name", "org.example.App", "--scope", "user", "--why", "the user installation was deliberately restored"], { env });
  assert.equal(result.code, 0, result.out);
  archive = execFileSync(process.execPath, [SCRIPT, "recipe", "export-directory"], { env: { ...source.env, ...env }, maxBuffer: 4 * 1024 * 1024 });
  extracted = fs.mkdtempSync(path.join(os.tmpdir(), "oc-state-scoped-restored-"));
  execFileSync("tar", ["--zstd", "--extract", "--file=-", "--directory", extracted], { input: archive });
  manifest = JSON.parse(fs.readFileSync(path.join(extracted, "recipe.json"), "utf8"));
  assert.deepEqual(manifest.dependencies.map((dependency) => [dependency.scope, dependency.version]), [["system", "2.0"], ["user", "1.0"]]);
});

test("recipe: selected unsupported home software is disclosed as unresolved", () => {
  const source = sandbox();
  const executable = path.join(source.dir, ".local", "bin", "custom-tool");
  fs.mkdirSync(path.dirname(executable), { recursive: true });
  fs.writeFileSync(executable, "#!/bin/sh\nexit 0\n");
  fs.chmodSync(executable, 0o755);
  assert.equal(source.run(["baseline"]).code, 0);
  const selected = source.run(["recipe", "select-software", "--manager", "home", "--name", "~/.local/bin/custom-tool", "--why", "the selected tool has no portable installer"], { env: { PATH: "/usr/bin:/bin" } });
  assert.equal(selected.code, 0, selected.out);
  const archive = execFileSync(process.execPath, [SCRIPT, "recipe", "export-directory"], { env: { ...source.env, PATH: "/usr/bin:/bin" }, maxBuffer: 4 * 1024 * 1024 });
  const extracted = fs.mkdtempSync(path.join(os.tmpdir(), "oc-state-unresolved-"));
  execFileSync("tar", ["--zstd", "--extract", "--file=-", "--directory", extracted], { input: archive });
  const manifest = JSON.parse(fs.readFileSync(path.join(extracted, "recipe.json"), "utf8"));
  assert.ok(manifest.unresolved.some((item) => item.identity === "home:~/.local/bin/custom-tool:home"));
  assert.match(JSON.stringify(manifest), /no portable installer/);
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

test("state: concurrent journal writers serialize without losing events", async () => {
  const s = sandbox();
  const results = await Promise.all(Array.from({ length: 12 }, (_, i) => runConcurrent(s, [
    "record", "--area", "parallel", "--key", `worker-${i}`, "--value", String(i), "--why", "concurrent writer test",
  ])));
  assert.ok(results.every((result) => result.code === 0), results.map((result) => result.output).join("\n"));
  const journal = fs.readFileSync(path.join(s.stateDir, "journal.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(journal.length, 12);
  assert.equal(new Set(journal.map((event) => event.key)).size, 12);
});

test("state: concurrent artifact records keep every blob and journal event", async () => {
  const s = sandbox();
  const artifacts = Array.from({ length: 12 }, (_, i) => {
    const file = path.join(s.dir, `artifact-${i}.txt`);
    fs.writeFileSync(file, `artifact-${i}\n`);
    return file;
  });
  const results = await Promise.all(artifacts.map((artifact, i) => runConcurrent(s, [
    "record", "--area", "artifacts", "--key", `worker-${i}`, "--value", "enabled",
    "--why", "concurrent artifact test", "--artifact", artifact,
  ])));
  assert.ok(results.every((result) => result.code === 0), results.map((result) => result.output).join("\n"));
  const journal = fs.readFileSync(path.join(s.stateDir, "journal.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(journal.length, 12);
  assert.equal(fs.readdirSync(path.join(s.stateDir, "blobs")).length, 12);
  assert.equal(fs.readFileSync(path.join(s.stateDir, "state.yaml"), "utf8"), require("../state/oc-state").renderStateYaml(journal));
});

test("recipe: a directory recipe applies files, verifies functionality, and preserves ownership", () => {
  const archive = operationalArchive();
  const target = sandbox();
  assert.equal(target.run(["baseline"]).code, 0);
  let result = target.run(["recipe", "install"], { env: { PATH: "/usr/bin:/bin" }, input: archive });
  assert.equal(result.code, 0, result.out);
  assert.equal(fs.readFileSync(path.join(target.dir, ".config", "portable", "config.txt"), "utf8"), "portable configuration\n");
  const metadata = JSON.parse(fs.readFileSync(path.join(target.stateDir, "recipe-install.json"), "utf8"));
  assert.equal(metadata.id, "example.portable-agent");
  result = target.run(["recipe", "functional-verify", "--json"], { env: { PATH: "/usr/bin:/bin" }, input: archive });
  assert.equal(result.code, 0, result.out);
  assert.match(result.out, /installed_functionality/);
  fs.writeFileSync(path.join(target.dir, ".config", "personal.txt"), "keep me\n");
  result = target.run(["recipe", "install"], { env: { PATH: "/usr/bin:/bin" }, input: archive });
  assert.equal(result.code, 0, result.out);
  assert.equal(fs.readFileSync(path.join(target.dir, ".config", "personal.txt"), "utf8"), "keep me\n");
});

test("recipe diff: reports operational file changes before application", () => {
  const target = sandbox();
  const initial = operationalArchive();
  assert.equal(target.run(["baseline"]).code, 0);
  assert.equal(target.run(["recipe", "install"], { env: { PATH: "/usr/bin:/bin" }, input: initial }).code, 0);

  const revised = operationalArchive("revised configuration\n", "test \"$(cat ~/.config/portable/config.txt)\" = \"revised configuration\"");
  const result = target.run(["recipe", "diff", "--json"], { env: { PATH: "/usr/bin:/bin" }, input: revised });
  assert.equal(result.code, 0, result.out);
  const diff = JSON.parse(result.out);
  assert.deepEqual(diff.added, []);
  assert.deepEqual(diff.removed, []);
  assert.deepEqual(diff.changed, ["file.configuration.configuration/portable/config.txt"]);
  assert.equal(diff.clean, false);
});

test("recipe: operational export reconstructs a directory recipe from installed files", () => {
  const target = sandbox();
  assert.equal(target.run(["baseline"]).code, 0);
  assert.equal(target.run(["recipe", "install"], { env: { PATH: "/usr/bin:/bin" }, input: operationalArchive() }).code, 0);
  const archive = execFileSync(process.execPath, [SCRIPT, "recipe", "export-directory"], {
    env: { ...target.env, PATH: "/usr/bin:/bin" }, maxBuffer: 4 * 1024 * 1024,
  });
  const names = execFileSync("tar", ["--zstd", "--list", "--file=-"], { input: archive, encoding: "utf8" });
  assert.match(names, /recipe\.json/);
  assert.match(names, /configuration\/portable\/config\.txt/);
  assert.doesNotMatch(names, /journal\.jsonl|recipe-install\.json|\.fauxmarchy/);
  const extracted = fs.mkdtempSync(path.join(os.tmpdir(), "exported-recipe-"));
  execFileSync("tar", ["--zstd", "--extract", "--file=-", "--directory", extracted], { input: archive });
  const manifest = JSON.parse(fs.readFileSync(path.join(extracted, "recipe.json"), "utf8"));
  assert.equal(manifest.version, 2);
  assert.equal(manifest.files.configuration[0].source, "configuration/portable/config.txt");
});

test("recipe: operational re-export preserves and executes standalone custom verification", () => {
  const target = sandbox();
  const customCheck = 'test -f "$HOME/standalone-check" && touch "$HOME/standalone-check-ran"';
  const archive = operationalArchive("portable configuration\n", undefined, [
    { name: "custom.standalone", command: customCheck, timeout_ms: 30000 },
  ]);
  assert.equal(target.run(["baseline"], { env: { PATH: "/usr/bin:/bin" } }).code, 0);
  fs.writeFileSync(path.join(target.dir, "standalone-check"), "present\n");
  let result = target.run(["recipe", "install"], { env: { PATH: "/usr/bin:/bin" }, input: archive });
  assert.equal(result.code, 0, result.out);
  fs.rmSync(path.join(target.dir, "standalone-check-ran"));

  const reexported = execFileSync(process.execPath, [SCRIPT, "recipe", "export-directory"], {
    env: { ...target.env, PATH: "/usr/bin:/bin" }, maxBuffer: 4 * 1024 * 1024,
  });
  const extracted = fs.mkdtempSync(path.join(os.tmpdir(), "oc-state-standalone-reexport-"));
  execFileSync("tar", ["--zstd", "--extract", "--file=-", "--directory", extracted], { input: reexported });
  const manifest = JSON.parse(fs.readFileSync(path.join(extracted, "recipe.json"), "utf8"));
  assert.deepEqual(manifest.verify.find((check) => check.name === "custom.standalone"), {
    name: "custom.standalone", command: customCheck, timeout_ms: 30000,
  });

  result = target.run(["recipe", "functional-verify", "--json"], { env: { PATH: "/usr/bin:/bin" }, input: reexported });
  assert.equal(result.code, 0, result.out);
  assert.equal(fs.existsSync(path.join(target.dir, "standalone-check-ran")), true);
});

test("recipe: failed functional verification rolls back files and metadata", () => {
  const target = sandbox();
  assert.equal(target.run(["baseline"]).code, 0);
  assert.equal(target.run(["recipe", "install"], { env: { PATH: "/usr/bin:/bin" }, input: operationalArchive() }).code, 0);
  const before = JSON.parse(fs.readFileSync(path.join(target.stateDir, "recipe-install.json"), "utf8"));
  const failed = target.run(["recipe", "update"], { env: { PATH: "/usr/bin:/bin" }, input: operationalArchive("changed configuration\n", "false") });
  assert.notEqual(failed.code, 0);
  assert.equal(fs.readFileSync(path.join(target.dir, ".config", "portable", "config.txt"), "utf8"), "portable configuration\n");
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(target.stateDir, "recipe-install.json"), "utf8")), before);
});

test("recipe: an operational update cannot replace another recipe's owned file", () => {
  const first = operationalArchive();
  const secondDir = fs.mkdtempSync(path.join(os.tmpdir(), "recipe-dir-"));
  fs.mkdirSync(path.join(secondDir, "configuration", "portable"), { recursive: true });
  const payload = path.join(secondDir, "configuration", "portable", "config.txt");
  fs.writeFileSync(payload, "foreign configuration\n");
  const hash = crypto.createHash("sha256").update(fs.readFileSync(payload)).digest("hex");
  fs.writeFileSync(path.join(secondDir, "recipe.json"), JSON.stringify({
    format: "fauxmarchy-shareable-recipe", version: 2, id: "other.recipe", name: "Other", entries: [], artifacts: [], dependencies: [],
    files: { configuration: [{ source: "configuration/portable/config.txt", target: "~/.config/portable/config.txt", sha256: hash }], skills: [], integrations: [], artifacts: [] },
    verify: [],
  }));
  const second = execFileSync("tar", ["--zstd", "--create", "--file=-", "--directory", secondDir, "recipe.json", "configuration/portable/config.txt"], { env: { ...process.env, PATH: "/usr/bin:/bin" } });
  const target = sandbox();
  assert.equal(target.run(["baseline"]).code, 0);
  assert.equal(target.run(["recipe", "install"], { env: { PATH: "/usr/bin:/bin" }, input: first }).code, 0);
  const refused = target.run(["recipe", "update"], { env: { PATH: "/usr/bin:/bin" }, input: second });
  assert.notEqual(refused.code, 0);
  assert.match(refused.out, /cannot update installed recipe|cannot overwrite/);
});

test("state: every state-directory replacement boundary recovers safely", () => {
  const source = sandbox();
  assert.equal(source.run(["baseline"]).code, 0);
  const archive = execFileSync(process.execPath, [SCRIPT, "export"], { env: { ...source.env, PATH: "/usr/bin:/bin" }, maxBuffer: 4 * 1024 * 1024 });
  for (const phase of ["prepared", "old-moved-before-marker", "old-moved", "new-installed"]) {
    const target = sandbox();
    assert.equal(target.run(["baseline"]).code, 0, phase);
    const failed = target.run(["import"], { env: { PATH: "/usr/bin:/bin", FAUXMARCHY_TEST_FAIL_COMMIT_PHASE: phase }, input: archive });
    assert.notEqual(failed.code, 0, phase);
    if (phase === "old-moved-before-marker") {
      assert.equal(fs.existsSync(target.stateDir), false, "the injected interruption must occur after the rename");
    }
    const recovered = target.run(["import"], { env: { PATH: "/usr/bin:/bin" }, input: archive });
    assert.equal(recovered.code, 0, `${phase}: ${recovered.out}`);
    assert.equal(fs.existsSync(path.join(target.stateDir, "state.yaml")), true, phase);
    assert.equal(fs.readdirSync(path.dirname(target.stateDir)).filter((name) => name.startsWith(".oc-state-transaction-")).length, 0, phase);
  }
});
