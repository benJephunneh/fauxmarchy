const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { loadAgentEnv } = require("../interface-service/utils/env");

test("canonical guest env path preserves the legacy override", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fauxmarchy-env-"));
  const canonical = path.join(dir, "canonical.env");
  const legacy = path.join(dir, "legacy.env");
  const keys = ["FAUXMARCHY_AGENT_ENV", "OPEN_COMPUTER_AGENT_ENV"];
  const prior = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  try {
    fs.writeFileSync(canonical, "# synthetic config\n");
    fs.writeFileSync(legacy, "# synthetic config\n");
    delete process.env.FAUXMARCHY_AGENT_ENV;
    process.env.OPEN_COMPUTER_AGENT_ENV = legacy;
    assert.equal(loadAgentEnv(null, new Set()), legacy);
    process.env.FAUXMARCHY_AGENT_ENV = canonical;
    assert.equal(loadAgentEnv(null, new Set()), canonical);
    assert.equal(loadAgentEnv(legacy, new Set()), legacy);
  } finally {
    for (const key of keys) {
      if (prior[key] === undefined) delete process.env[key];
      else process.env[key] = prior[key];
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
