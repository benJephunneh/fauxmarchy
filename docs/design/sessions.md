# Design: sessions as sessions

Status: agreed 2026-11-20. Written before implementation, because the resume key
and the desktop lock are the two things that are expensive to retrofit.

## The complaint this answers

One agent had exactly one conversation, and it was whatever happened last. There
was no way to run "the plugin thing" and "the VM networking thing" as separate
threads, no way to name them, and nothing in the UI saying which one you were in.
There *was* a session id, but it was reminted at boot and the resume key hung off
the *workspace*, so a conversation could not be called up — only inherited.

## The model

A session is a record. One file per agent, plus one transcript per session:

```
~/.local/state/open-computer/sessions-agent.json
~/.local/state/open-computer/chat-agent-<id>.jsonl
```

```json
{"active": "6f2c…",
 "sessions": {
   "6f2c…": {
     "id": "6f2c…",
     "name": "database-manager plugin",
     "harness": "codex",
     "resume": {"codex": "01a1fa0e-98ff-…"},
     "created_at": "2026-11-20T08:02:11.000Z",
     "updated_at": "2026-11-20T08:11:27.000Z",
     "preview": "I'd like to create a plugin for Omarchy that functions as…",
     "messages": 14,
     "status": "idle"
   }}}
```

Four fields carry the whole idea:

- **`name`** — the user's, or taken from the first prompt if they never give one.
  A session you cannot name is a session you cannot find.
- **`resume`** — a *map* keyed by harness. Run a session on Codex, switch to
  Hermes, switch back: each harness continues its own thread instead of
  inheriting a stranger's. This is the fix for the `ws_agent` key being one
  coarse value.
- **`preview`** — the first ~120 characters of the first user message, so the list
  is readable before you open anything.
- **`status`** — `idle`, `running` (this session is the one generating), or
  `background` (a turn continues in it while you are elsewhere).

`messages` is the count of logged chat messages, not tool calls.

## Lifecycle

| call | meaning |
| --- | --- |
| `POST /api/v1/sessions` `{name?}` | create and activate a new session |
| `GET /api/v1/sessions` | list, newest first, with name/preview/harness/status |
| `POST /api/v1/sessions/:id/activate` | make it current; the next prompt resumes its thread |
| `PATCH /api/v1/sessions/:id` `{name}` | rename |
| `DELETE /api/v1/sessions/:id` | record, transcript and resume entry removed from disk |
| `GET /api/v1/sessions/:id/messages` | transcript |

`POST /api/v1/new-session` stays as an alias for create-with-no-name, because the
UI and `scripts/test.sh` already call it.

### Boot

A restart produces a **fresh, unnamed session** and leaves the list intact.
Nothing auto-adopts. Auto-adopt sounds convenient and is the reason "which
conversation am I in?" was unanswerable before: the machine decided for you.

### Deleting

`DELETE` really deletes: record, transcript, resume entry. What the agent *built*
is untouched — the guest, the deliverables, the files. The confirm says so, and
the default button is Cancel.

## Switching while a turn is running

Three choices, and each has a distinct meaning:

```
A turn is running.
                                          [ Stop and switch ]
                                          [ Keep running, switch ]
                                          [ Cancel ]
```

- **Stop and switch** — `SIGKILL` through the existing abort path, then activate.
  The interrupted turn stays in its own transcript, marked interrupted.
- **Keep running, switch** — the turn is *detached*, not killed. Its session is
  promoted to `background`, its harness thread stays with it, and you go
  elsewhere. When it finishes, the result lands in that session and the badge
  clears. A prompt typed in the session you moved to is **queued**, not injected
  into the running turn, and starts when that turn ends.
- **Cancel** — nothing happens. No half-activated session.

### Fork, not share

The running turn owns a thread id. Detaching moves that id to the session it now
belongs to; the session you came *from* starts a fresh thread next turn. Two
sessions cannot share one harness thread — attempting it interleaves two
histories into one, which is worse than either losing context or forking.

### The desktop lock

There is one guest, one pointer, one keyboard. A background turn that is mid-`click`
and a foreground turn that also wants to click will collide, and the failure looks
like an agent going insane rather than a coordination bug.

So: **one turn runs at a time, and a running turn holds the desktop.** Whatever is
detached keeps the machine; prompts typed elsewhere queue behind it (the API
answers `202 queued` and the header shows the queue). This is stricter than
"concurrent chat" and it is the honest version: there is no way to tell, before a
turn starts, whether a chat reply will reach for the mouse.

The guest does not become unusable — you can read other sessions, and the running
turn finishes on its own. But nothing else types into it while it works.

## What this is not

- Not concurrency. One turn at a time generates; two sessions do not run side by side.
- Not a task queue. Detaching is "keep going", not "schedule for later".
- Not the subagent system. Delegation decomposes a task into steps and synthesizes
  an answer back; detaching preserves a conversation. Same plumbing, different thing.
- No change to what a harness can do. This is bookkeeping around turns.
