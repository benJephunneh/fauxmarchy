const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { driftSection } = require("../interface-service/state/drift");

// A stand-in for oc-state, so the test describes the sentence the agent reads
// rather than the machine the test happens to run on.
function fakeBin(payload) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "drift-"));
  const bin = path.join(dir, "oc-state");
  fs.writeFileSync(bin, `#!/bin/sh\ncat <<'JSON'\n${JSON.stringify(payload)}\nJSON\n`, { mode: 0o755 });
  return bin;
}

const empty = {
  count: 0, clean: true,
  packages: { added: [], removed: [] },
  units: { added: [], removed: [] },
  config: { added: [], removed: [], changed: [] },
};

test("drift: a clean machine adds nothing to the prompt", () => {
  assert.equal(driftSection({ bin: fakeBin({ drift: empty }) }), "");
});

test("drift: a missing oc-state adds nothing and does not throw", () => {
  assert.equal(driftSection({ bin: "/nonexistent/oc-state" }), "");
});

test("drift: unrecorded changes are named, with the two things to do about them", () => {
  const bin = fakeBin({
    drift: {
      count: 2, clean: false,
      packages: { added: ["postgresql"], removed: [] },
      units: { added: [], removed: [] },
      config: { added: ["~/.config/omarchy/plugins/local.database-manager"], removed: [], changed: [] },
    },
  });
  const line = driftSection({ bin });
  assert.match(line, /2 change\(s\)/);
  assert.match(line, /package postgresql installed/);
  assert.match(line, /local\.database-manager created/);
  assert.match(line, /record them with record_state/);
  assert.match(line, /revert them/);
});

test("drift: a long list is truncated rather than pasted into the prompt", () => {
  const many = Array.from({ length: 20 }, (_, i) => `pkg${i}`);
  const bin = fakeBin({
    drift: {
      count: 20, clean: false,
      packages: { added: many, removed: [] },
      units: { added: [], removed: [] },
      config: { added: [], removed: [], changed: [] },
    },
  });
  const line = driftSection({ bin });
  assert.match(line, /and 14 more/);
  assert.ok(line.length < 800, `line should stay small, got ${line.length} chars`);
});
