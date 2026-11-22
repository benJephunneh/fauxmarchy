const fs = require("fs");
const path = require("path");
const { v4: uuidv4 } = require("uuid");
const { LOGS_DIR, AGENT_NAME } = require("../config");

// ─── Sessions are records ──────────────────────────────────────────────────
// A conversation is an object you can name, list and come back to — not "whatever
// happened last". Each record carries the resume id *per harness*, so switching
// harness mid-session and back continues each harness's own thread instead of
// inheriting a stranger's, and a session can be resumed across a restart because
// its id is on disk rather than minted at boot.
//
// Boot does not adopt the previous session: `active` is deliberately not restored
// at startup. The list is how you get back; nothing decides for you.

const STATE_PATH = path.join(LOGS_DIR, `sessions-${AGENT_NAME}.json`);
const PREVIEW_CHARS = 120;
const NAME_CHARS = 48;

let _activeId = null;

// ─── Persistence ───────────────────────────────────────────────────────────

function _emptyState() {
  return { active: null, sessions: {} };
}

function _readState() {
  try {
    const raw = JSON.parse(fs.readFileSync(STATE_PATH, "utf8"));
    if (!raw || typeof raw !== "object" || !raw.sessions) return _emptyState();
    return { active: raw.active || null, sessions: raw.sessions };
  } catch {
    return _emptyState();
  }
}

function _writeState(state) {
  try {
    fs.mkdirSync(LOGS_DIR, { recursive: true });
    const tmp = `${STATE_PATH}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
    fs.renameSync(tmp, STATE_PATH);
  } catch (err) {
    console.error(`[sessions] could not persist state: ${err.message}`);
  }
}

function _migrateLegacyIndex(state) {
  // Older builds kept only an append-only events file. Those conversations are
  // still on disk and still readable, so they become unnamed records rather than
  // disappearing the first time this build runs.
  const indexFile = path.join(LOGS_DIR, `sessions-${AGENT_NAME}.jsonl`);
  if (!fs.existsSync(indexFile)) return state;
  const starts = {};
  const ends = {};
  const deleted = new Set();
  for (const line of fs.readFileSync(indexFile, "utf8").split("\n")) {
    if (!line) continue;
    try {
      const entry = JSON.parse(line);
      if (entry.event === "session_start") starts[entry.id] = entry;
      if (entry.event === "session_end") ends[entry.id] = entry;
      if (entry.event === "session_deleted") deleted.add(entry.id);
    } catch {}
  }
  for (const [id, start] of Object.entries(starts)) {
    if (state.sessions[id] || deleted.has(id)) continue;
    const messages = _readTranscript(id);
    state.sessions[id] = {
      id,
      name: null,
      harness: null,
      resume: {},
      created_at: start.started_at,
      updated_at: ends[id]?.ended_at || start.started_at,
      preview: messages.find((m) => m.role === "user")?.content?.slice(0, PREVIEW_CHARS) || "",
      messages: ends[id]?.messages ?? messages.length,
      status: "idle",
    };
  }
  return state;
}

function _load() {
  const state = _readState();
  // Migrate once, when there is no state file yet. Doing it whenever the record
  // count hits zero would resurrect every conversation the user deleted.
  if (!fs.existsSync(STATE_PATH)) return _migrateLegacyIndex(state);
  return state;
}

// ─── Lifecycle ─────────────────────────────────────────────────────────────

function startSession({ name = null } = {}) {
  const state = _load();
  _closeRunning(state);
  const id = uuidv4();
  const now = new Date().toISOString();
  state.sessions[id] = {
    id,
    name: name || null,
    harness: null,
    resume: {},
    created_at: now,
    updated_at: now,
    preview: "",
    messages: 0,
    status: "idle",
  };
  state.active = id;
  _writeState(state);
  _activeId = id;
  _appendIndex({ event: "session_start", id, agent: AGENT_NAME, started_at: now });
  return id;
}

/**
 * The active session, created lazily on the first message after a boot. The
 * previous session is deliberately *not* adopted: the list is how you go back,
 * and a machine that decides which conversation you are in is how "which one am
 * I in?" became unanswerable. `state.active` is a record of the last session,
 * not an instruction.
 */
function ensureActive() {
  if (_activeId && _load().sessions[_activeId]) return _activeId;
  return startSession();
}

function activateSession(id) {
  const state = _load();
  if (!state.sessions[id]) return false;
  _closeRunning(state);
  state.active = id;
  state.sessions[id].status = "idle";
  _writeState(state);
  _activeId = id;
  return true;
}

function currentSession() {
  const state = _load();
  const record = _activeId ? state.sessions[_activeId] : null;
  if (!record) return null;
  return { ...record, started_at: record.created_at };
}

/**
 * Where to write a message that belongs to no running turn — an idle nudge, a
 * shutdown notice. It goes to the session that was last active, and never creates
 * one: only a turn or a deliberate "new session" mints a conversation.
 */
function activeOrLast() {
  if (_activeId) {
    const record = _load().sessions[_activeId];
    if (record) return record;
  }
  const state = _load();
  return state.active ? state.sessions[state.active] || null : null;
}

function getSession(id) {
  const record = _load().sessions[id];
  return record ? { ...record } : null;
}

function setStatus(id, status) {
  const state = _load();
  if (!state.sessions[id]) return null;
  state.sessions[id].status = status;
  state.sessions[id].updated_at = new Date().toISOString();
  _writeState(state);
  return status;
}

/** A turn was interrupted or detached: exactly one session may be running. */
function _closeRunning(state) {
  for (const record of Object.values(state.sessions)) {
    if (record.status === "running") record.status = "idle";
  }
}

function endSession({ exitCode } = {}) {
  const state = _load();
  const id = _activeId || state.active;
  if (!id || !state.sessions[id]) return;
  state.sessions[id].status = "idle";
  state.sessions[id].updated_at = new Date().toISOString();
  _writeState(state);
  _appendIndex({
    event: "session_end",
    id,
    ended_at: state.sessions[id].updated_at,
    messages: state.sessions[id].messages,
    exit_code: exitCode ?? null,
  });
  _activeId = null;
}

function renameSession(id, name) {
  const state = _load();
  if (!state.sessions[id]) return null;
  state.sessions[id].name = String(name || "").slice(0, NAME_CHARS + 40) || null;
  _writeState(state);
  return { ...state.sessions[id] };
}

/**
 * Deleting means deleting: record, transcript and resume entry. The agent's work
 * — the guest, the deliverables, the files it wrote — is untouched, and the
 * confirm in the UI says so.
 */
function deleteSession(id) {
  const state = _load();
  if (!state.sessions[id]) return false;
  delete state.sessions[id];
  if (state.active === id) state.active = null;
  if (_activeId === id) _activeId = null;
  _writeState(state);
  try {
    fs.unlinkSync(_chatFilePath(id));
  } catch {}
  _appendIndex({ event: "session_deleted", id, deleted_at: new Date().toISOString() });
  return true;
}

// ─── Message logging ───────────────────────────────────────────────────────

/**
 * Appends a chat message to a session's transcript. `sessionId` is explicit
 * because a detached turn keeps writing to the session it belongs to while the
 * user is looking at a different one.
 */
function logChatMessage({ role, content, sessionId }) {
  const id = sessionId || activeOrLast()?.id || ensureActive();
  const state = _load();
  const record = state.sessions[id];
  const text = String(content || "");
  if (record) {
    record.messages += 1;
    record.updated_at = new Date().toISOString();
    if (role === "user" && !record.preview) record.preview = text.slice(0, PREVIEW_CHARS);
    if (role === "user" && !record.name) record.name = text.slice(0, NAME_CHARS).trim() || null;
    _writeState(state);
  }
  _appendChatFile(id, {
    ts: new Date().toISOString(),
    session_id: id,
    agent: AGENT_NAME,
    role,
    content: text.slice(0, 32_000),
  });
}

// ─── Queries ───────────────────────────────────────────────────────────────

function listSessions(limit = 50) {
  const state = _load();
  // Only a session this process actually selected is "active". `state.active` is a
  // note about the last session, not a claim about the current one.
  const active = _activeId;
  return Object.values(state.sessions)
    .sort((a, b) => String(b.updated_at).localeCompare(String(a.updated_at)))
    .slice(0, limit)
    .map((record) => ({
      id: record.id,
      name: record.name,
      agent: AGENT_NAME,
      harness: record.harness,
      started_at: record.created_at,
      updated_at: record.updated_at,
      ended_at: record.status === "idle" ? record.updated_at : null,
      messages: record.messages,
      preview: record.preview,
      status: record.status,
      active: record.id === active,
    }));
}

function getSessionMessages(sessionId) {
  return _readTranscript(sessionId);
}

function _readTranscript(sessionId) {
  const file = _chatFilePath(sessionId);
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return null;
      }
    })
    .filter(Boolean);
}

// ─── Harness bookkeeping ───────────────────────────────────────────────────

function setHarness(sessionId, harness) {
  const state = _load();
  if (!state.sessions[sessionId]) return;
  state.sessions[sessionId].harness = harness;
  _writeState(state);
}

function setResume(sessionId, harness, resumeId) {
  const state = _load();
  const record = state.sessions[sessionId];
  if (!record) return;
  record.resume = record.resume || {};
  record.resume[harness] = resumeId;
  _writeState(state);
}

function getResume(sessionId, harness) {
  const record = _load().sessions[sessionId];
  return record?.resume?.[harness] || null;
}

// ─── File helpers ──────────────────────────────────────────────────────────

function _indexPath() {
  return path.join(LOGS_DIR, `sessions-${AGENT_NAME}.jsonl`);
}

function _chatFilePath(sessionId) {
  return path.join(LOGS_DIR, `chat-${AGENT_NAME}-${sessionId}.jsonl`);
}

function _appendIndex(entry) {
  try {
    fs.mkdirSync(LOGS_DIR, { recursive: true });
    fs.appendFileSync(_indexPath(), JSON.stringify(entry) + "\n");
  } catch {}
}

function _appendChatFile(sessionId, entry) {
  try {
    fs.mkdirSync(LOGS_DIR, { recursive: true });
    fs.appendFileSync(_chatFilePath(sessionId), JSON.stringify(entry) + "\n");
  } catch {}
}

/** Test seam: forget in-memory pointers so a fresh process view can be simulated. */
function _resetForTests() {
  _activeId = null;
}

module.exports = {
  startSession,
  activeOrLast,
  ensureActive,
  activateSession,
  currentSession,
  getSession,
  endSession,
  renameSession,
  deleteSession,
  setStatus,
  logChatMessage,
  listSessions,
  getSessionMessages,
  setHarness,
  setResume,
  getResume,
  STATE_PATH,
  _resetForTests,
};
