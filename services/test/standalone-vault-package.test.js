const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

test("extracted broker stages and tests outside the Fauxmarchy checkout", (t) => {
  const source = path.resolve(__dirname, "../../standalone/fx-vault");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "fx-vault-package-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const dest = path.join(tmp, "package");
  const run = (cmd, args, cwd) => spawnSync(cmd, args, { cwd, encoding: "utf8", timeout: 120000 });
  for (const script of ["install.sh", "phone/fx-approve"]) {
    const checked = run("bash", ["-n", path.join(source, script)], source);
    assert.equal(checked.status, 0, checked.stderr);
  }
  // Treat the package as a standalone source tree and include an untracked
  // synthetic local file; the installer must not copy it.
  const independent = path.join(tmp, "source");
  fs.cpSync(source, independent, { recursive: true });
  const extra = path.join(independent, "phone", "local-only.txt");
  fs.writeFileSync(extra, "synthetic local file; must not be included");
  const installed = run("bash", [path.join(independent, "install.sh"), "--prefix", dest], independent);
  assert.equal(installed.status, 0, installed.stderr);
  assert.equal(fs.existsSync(path.join(dest, "phone", "local-only.txt")), false);
  assert.ok(fs.existsSync(path.join(dest, "AGENTS.md")));
  assert.ok(fs.existsSync(path.join(dest, "install.sh")));
  assert.equal(run("bash", [path.join(source, "install.sh"), "--prefix", dest], source).status, 73);
  const tests = fs.readdirSync(path.join(dest, "test")).filter(name => name.endsWith(".test.js")).map(name => path.join("test", name));
  assert.equal(tests.length, 4);
  const result = run(process.execPath, ["--test", "--test-reporter=spec", ...tests], dest);
  assert.equal(result.status, 0, result.error?.message || result.stdout + result.stderr);
  console.log(result.stdout);
});
