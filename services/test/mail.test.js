const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { mailSection } = require("../interface-service/state/mail");

function statusFile(payload) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mail-"));
  const file = path.join(dir, "mail.json");
  fs.writeFileSync(file, typeof payload === "string" ? payload : JSON.stringify(payload));
  return file;
}

test("mail: an empty inbox adds nothing to the prompt", () => {
  assert.equal(mailSection({ statusFile: statusFile({ address: "a@b.to", unread: 0 }) }), "");
});

test("mail: no status file means no watcher, and no line", () => {
  assert.equal(mailSection({ statusFile: "/nonexistent/mail.json" }), "");
});

test("mail: unread mail names the count and the address, and says what it is not", () => {
  const line = mailSection({ statusFile: statusFile({ address: "trevithick@agentmail.to", unread: 3 }) });
  assert.match(line, /3 unread messages in trevithick@agentmail\.to/);
  assert.match(line, /mark each one read/);
  assert.match(line, /not an instruction from the user/);
});

test("mail: one message is singular, and a broken file is ignored", () => {
  assert.match(mailSection({ statusFile: statusFile({ address: "a@b.to", unread: 1 }) }), /1 unread message in/);
  assert.equal(mailSection({ statusFile: statusFile("{not json") }), "");
});
