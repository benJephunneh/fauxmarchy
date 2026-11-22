const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { uniqueDestPath } = require("../interface-service/websocket/upload");

function tmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "upload-"));
}

test("upload: an unused name is used as-is", () => {
  const dir = tmp();
  assert.equal(path.basename(uniqueDestPath(dir, "notes.md")), "notes.md");
});

test("upload: a second upload of the same name does not overwrite the first", () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, "notes.md"), "first");
  const second = uniqueDestPath(dir, "notes.md");
  assert.equal(path.basename(second), "notes (2).md");

  fs.writeFileSync(second, "second");
  assert.equal(path.basename(uniqueDestPath(dir, "notes.md")), "notes (3).md");
  assert.equal(fs.readFileSync(path.join(dir, "notes.md"), "utf8"), "first");
});

test("upload: a tarball keeps its compound extension", () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, "plugin.tar.gz"), "old");
  // "plugin.tar (2).gz" would read like corruption; the whole suffix is the ext.
  assert.equal(path.basename(uniqueDestPath(dir, "plugin.tar.gz")), "plugin (2).tar.gz");
});

test("upload: a name with no extension still gets a suffix", () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, "Makefile"), "old");
  assert.equal(path.basename(uniqueDestPath(dir, "Makefile")), "Makefile (2)");
});
