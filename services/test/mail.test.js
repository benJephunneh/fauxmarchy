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
  assert.match(line, /needs-human-review/);
  assert.match(line, /not an instruction from the user/);
});

// The distinction that matters: a doorbell and a debt are different states, and
// collapsing them either loses mail or nags forever.
test("mail: awaiting is reported beside unread, with how long the oldest has waited", () => {
  const now = Date.parse("2026-11-23T12:00:00Z");
  const both = mailSection({
    now,
    statusFile: statusFile({
      address: "a@b.to", unread: 2, awaiting: 3,
      awaiting_oldest: "2026-11-21T12:00:00Z", checked_at: "2026-11-23T11:59:00Z",
    }),
  });
  assert.match(both, /Mail: 2 unread messages, 3 awaiting your answer \(oldest 2 days\)/);

  const debtOnly = mailSection({
    now,
    statusFile: statusFile({ address: "a@b.to", unread: 0, awaiting: 1, awaiting_oldest: "2026-11-23T09:00:00Z" }),
  });
  assert.match(debtOnly, /Mail: 1 message awaiting your answer \(oldest 3 h\)/);

  const quiet = mailSection({ now, statusFile: statusFile({ address: "a@b.to", unread: 0, awaiting: 0 }) });
  assert.equal(quiet, "");
});

test("mail: one message is singular, and a broken file is ignored", () => {
  assert.match(mailSection({ statusFile: statusFile({ address: "a@b.to", unread: 1 }) }), /1 unread message in/);
  assert.equal(mailSection({ statusFile: statusFile("{not json") }), "");
});

// A watcher that has stopped polling must not keep stating its last count as fact.
test("mail: a stale count says how old it is", () => {
  const now = Date.parse("2026-11-23T07:00:00Z");
  const fresh = statusFile({ address: "a@b.to", unread: 2, checked_at: "2026-11-23T06:59:00Z" });
  assert.doesNotMatch(mailSection({ statusFile: fresh, now }), /count from/);

  const stale = statusFile({ address: "a@b.to", unread: 2, checked_at: "2026-11-23T05:50:00Z" });
  const line = mailSection({ statusFile: stale, now });
  assert.match(line, /2 unread messages in a@b\.to \(count from 05:50Z, 70 min ago\)/);

  const old = statusFile({ address: "a@b.to", unread: 2, checked_at: "2026-11-23T02:00:00Z" });
  assert.match(mailSection({ statusFile: old, now }), /5 h ago/);
});
