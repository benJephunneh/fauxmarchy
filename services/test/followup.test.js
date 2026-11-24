const { test } = require("node:test");
const assert = require("node:assert/strict");
const { workspace } = require("../interface-service/workspace");
const { sendAgentPrompt } = require("../interface-service/pi/process");

// The synthetic channel's __harnessChannel calls sendAgentPrompt again, so the
// "no launch record" fallback used to be an infinite loop: RangeError, a 500 the
// UI ignored, and a prompt that appeared in the chat and was never answered.

test("follow-up: no launch record reports failure instead of recursing", () => {
  const saved = workspace.piRpc;
  workspace.piRpc = {
    __harnessChannel: (p) => sendAgentPrompt(p, "session-with-no-record"),
    write() {},
  };
  assert.equal(sendAgentPrompt("hello", "session-with-no-record"), false);
  workspace.piRpc = saved;
});

test("follow-up: an unknown session is a no, not an exception", () => {
  assert.doesNotThrow(() => sendAgentPrompt("hello", "another-unknown-session"));
  assert.equal(sendAgentPrompt("hello", "another-unknown-session"), false);
});
