// Rotation for the per-session RPC trace. A three-step run writes ~18 MB, so an
// append-only file grows without bound in a long-lived agent.
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");

const { rotateTraceIfNeeded, TRACE_MAX_BYTES } = require("../interface-service/pi/process");

function tmpTrace(sizeBytes) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "trace-"));
  const file = path.join(dir, "agent.jsonl");
  fs.writeFileSync(file, Buffer.alloc(sizeBytes, 0x61));
  return file;
}

test("a trace below the cap is left alone", () => {
  const file = tmpTrace(1024);
  rotateTraceIfNeeded(file, true);
  assert.ok(fs.existsSync(file));
  assert.ok(!fs.existsSync(`${file}.1`));
});

test("a trace over the cap rotates to .1", () => {
  const file = tmpTrace(TRACE_MAX_BYTES + 1);
  rotateTraceIfNeeded(file, true);
  assert.ok(!fs.existsSync(file), "the live file is replaced");
  assert.ok(fs.existsSync(`${file}.1`), "the oversized file is kept as .1");
  assert.strictEqual(fs.statSync(`${file}.1`).size, TRACE_MAX_BYTES + 1);
});

test("rotation keeps two generations and no more", () => {
  const file = tmpTrace(TRACE_MAX_BYTES + 1);
  rotateTraceIfNeeded(file, true);                     // -> .1
  fs.writeFileSync(file, Buffer.alloc(TRACE_MAX_BYTES + 1, 0x62));
  rotateTraceIfNeeded(file, true);                     // .1 -> .2, new -> .1
  assert.ok(fs.existsSync(`${file}.1`));
  assert.ok(fs.existsSync(`${file}.2`));
  fs.writeFileSync(file, Buffer.alloc(TRACE_MAX_BYTES + 1, 0x63));
  rotateTraceIfNeeded(file, true);                     // .2 dropped
  assert.ok(fs.existsSync(`${file}.1`));
  assert.ok(fs.existsSync(`${file}.2`));
  assert.strictEqual(fs.statSync(`${file}.1`).size, TRACE_MAX_BYTES + 1);
  assert.strictEqual(fs.readFileSync(`${file}.2`, { encoding: "latin1" })[0], "b");
});

test("a missing file does not throw", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "trace-"));
  assert.doesNotThrow(() => rotateTraceIfNeeded(path.join(dir, "nope.jsonl"), true));
});
