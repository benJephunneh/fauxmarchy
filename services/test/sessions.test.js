// Sessions are the unit a user names, lists and returns to, so these assertions
// are about identity rather than about transcripts: which session is current, what
// it is called, whose thread it holds, and what deletion actually removes.

const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");

const home = fs.mkdtempSync(path.join(os.tmpdir(), "oc-sessions-"));
process.env.HOME = home;
process.env.AGENT_NAME = "testagent";

const chatLog = require("../interface-service/session/chat-log");

function freshState() {
  fs.rmSync(path.join(home, "logs"), { recursive: true, force: true });
  chatLog._resetForTests();
}

test("a session is named and previewed from its first user message", () => {
  freshState();
  const id = chatLog.startSession();
  chatLog.logChatMessage({ role: "user", content: "I'd like to create a plugin for Omarchy", sessionId: id });
  chatLog.logChatMessage({ role: "assistant", content: "Sure — which database?", sessionId: id });

  const listed = chatLog.listSessions().find((s) => s.id === id);
  assert.equal(listed.name, "I'd like to create a plugin for Omarchy");
  assert.match(listed.preview, /^I'd like to create a plugin/);
  assert.equal(listed.messages, 2);
  // A name the user gives wins over the derived one, and so does a rename.
  chatLog.renameSession(id, "database-manager plugin");
  assert.equal(chatLog.listSessions().find((s) => s.id === id).name, "database-manager plugin");
});

test("a restart does not adopt the previous session", () => {
  freshState();
  const first = chatLog.startSession({ name: "earlier work" });
  chatLog.logChatMessage({ role: "user", content: "hello", sessionId: first });

  // A new process: in-memory pointers are gone, the records on disk are not.
  chatLog._resetForTests();
  assert.equal(chatLog.currentSession(), null, "nothing is active after a boot");

  const second = chatLog.ensureActive();
  assert.notEqual(second, first, "the first message of a boot starts a new session");
  assert.ok(
    chatLog.listSessions().some((s) => s.id === first && s.name === "earlier work"),
    "the old conversation is still in the list",
  );
});

test("resume ids are kept per harness, so switching harness forks and switching back continues", () => {
  freshState();
  const id = chatLog.startSession({ name: "cross harness" });
  chatLog.setResume(id, "codex", "thread-codex-1");
  chatLog.setResume(id, "hermes", "thread-hermes-1");

  assert.equal(chatLog.getResume(id, "codex"), "thread-codex-1");
  assert.equal(chatLog.getResume(id, "hermes"), "thread-hermes-1");
  assert.equal(chatLog.getResume(id, "pi"), null, "a harness that never ran has no thread");
});

test("activating a session changes which conversation the next turn belongs to", () => {
  freshState();
  const a = chatLog.startSession({ name: "A" });
  const b = chatLog.startSession({ name: "B" });
  assert.equal(chatLog.currentSession().id, b);

  assert.equal(chatLog.activateSession(a), true);
  assert.equal(chatLog.currentSession().id, a);
  assert.equal(chatLog.activateSession("no-such-session"), false);
  assert.equal(chatLog.currentSession().id, a, "a failed activation changes nothing");
});

test("delete removes the record, the transcript and the resume entry", () => {
  freshState();
  const id = chatLog.startSession({ name: "throwaway" });
  chatLog.logChatMessage({ role: "user", content: "temporary", sessionId: id });
  chatLog.setResume(id, "codex", "thread-9");

  const transcript = path.join(home, "logs", `chat-testagent-${id}.jsonl`);
  assert.ok(fs.existsSync(transcript), "transcript exists before deletion");

  assert.equal(chatLog.deleteSession(id), true);
  assert.equal(fs.existsSync(transcript), false, "transcript is gone from disk");
  assert.equal(chatLog.getSession(id), null, "record is gone");
  assert.equal(chatLog.getResume(id, "codex"), null, "thread id is gone");
  assert.equal(chatLog.deleteSession(id), false, "deleting twice is not an error, but not a success");
});

test("a message outside a turn joins the last session instead of creating one", () => {
  freshState();
  const id = chatLog.startSession({ name: "idle nudge target" });
  chatLog.logChatMessage({ role: "user", content: "real prompt", sessionId: id });

  // A shutdown notice, an idle nudge, anything broadcast with no turn running:
  // it must not mint a phantom conversation or steal the active pointer.
  chatLog._resetForTests();
  const before = chatLog.listSessions().length;
  chatLog.logChatMessage({ role: "assistant", content: "shutting down" });

  const sessions = chatLog.listSessions();
  assert.equal(sessions.length, before, "no new session was created");
  const record = sessions.find((s) => s.id === id);
  assert.equal(record.messages, 2, "the message landed in the last session");
});
