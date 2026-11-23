# The HTTP API

The interface service runs inside each agent's guest and listens on `:8080`. The
host forwards it to `9800 + index` (agent 1 → 9800, agent 2 → 9801 …), so from
your machine it is `http://localhost:9800` for the first agent.

Two shapes of truth:

- **Agents** never use this API. They reach the desktop through the MCP server
  (`/opt/open-computer/mcp-server.cjs`, 28 tools), whose tool descriptions are
  their documentation.
- **Everything else** — the web UI, `scripts/window.sh`, anything you build —
  uses the endpoints below.

**No authentication.** The service binds to localhost inside the guest and is
reachable only through the VM's port forward. Treat every endpoint as
trusted-local; do not publish it.

Shapes below were taken from a running agent, not from reading code alone.

---

## Health and status

### `GET /api/v1/ping`

Liveness only. Cheap enough to poll.

```json
{"service":"interface-service","agent":"agent","status":"ok","uptime_seconds":6340,
 "node_version":"v26.12.0","platform":"linux","arch":"x64","memory_mb":91,"port":"8080"}
```

### `GET /api/v1/status`

Conversation state. `agent_status` is one of `idle`, `running`, `done`.

```json
{"workspace_id":"ws_agent","name":"agent","status":"running","agent_status":"done",
 "last_exit_code":0,"subagent_run":null}
```

---

## Prompts and control

### `POST /api/v1/prompt`

```json
{"prompt": "what is in this window?"}
```

Returns **immediately**; it does not wait for the answer. Replies stream over the
websocket as `agent_delta`, `chat_message`, `agent_log` and `agent_done`. Any
client that expects the answer in the HTTP response will appear broken.

| status | meaning |
| --- | --- |
| `prompt_sent` | dispatched to the agent |
| `plan_pending` | the preflight decided to plan first; `requestId` follows |
| `subagents_pending` | preflight chose sequential subagents; `requestId` follows |

Failure modes worth knowing: `400` when `prompt` is missing; `500` when the
selected harness needs a provider key and none is configured. A harness that
authenticates by itself (Codex on a ChatGPT login) is exempt — see
`requires_api_key` under `GET /api/v1/harness`.

### `POST /api/v1/abort` `{mode?}`

`mode` is `kill` (default) or `detach`.

- `kill` — `SIGKILL` the agent, mark its session idle, abort subagent runs, clean
  the desktop. `{"status":"aborted"}`
- `detach` — leave the process running and mark its session `background`; the
  desktop stays with it and prompts in other sessions queue. `{"status":"detached","session_id":"…"}`

`{"status":"no_agent_running"}` when there was nothing to stop.

### `POST /api/v1/compact`

Asks a running **pi** agent to compact its context. On a one-shot harness
(Codex, Hermes) there is no live RPC handle, so this returns
`{"status":"no_agent_running"}`.

### `POST /api/v1/new-session`

Starts a fresh conversation: ends the chat session, **clears the harness resume
id** (so the next turn is a genuinely new thread, not a resumed one), kills the
agent and clears buffered logs.

```json
{"status":"ok"}
```

### `POST /api/v1/subagents/:runId/abort`

```json
{"status":"aborted","runId":"..."}
```

`404` if that run is not the active one.

---

## Plans and questions

### `POST /api/v1/plan-response`

Answers a pending plan review.

```json
{"requestId":"plan-...","action":"approve","items":[...],"answers":{...}}
```

- `action: "approve"` → `{"status":"approved"}` and delegation starts.
- `action: "deny"` → `{"status":"regenerating","requestId":"<new>"}`; the planner
  revises with your `feedback`.
- `404` when the id does not match the pending plan; `400` for a missing
  `requestId` or an unknown action.

### `POST /api/v1/help-response`

Answers an agent's `ask_for_help`. `{"requestId":"...","response":"..."}` →
`{"status":"ok"}`. `404` for an unknown id, `500` when the agent is gone.

The same thing can be done by sending the next `/api/v1/prompt`, which is routed
to the waiting agent when one is blocked on a question.

---

## Runtime configuration

### `GET /api/v1/config` · `POST /api/v1/config`

```json
{"model":"gpt-4o","api_key_set":false,"base_url":"","context_window":32000,
 "parallel_tool_calls":false}
```

`POST` accepts any subset of `api_key`, `model`, `base_url`,
`parallel_tool_calls`, and returns the resulting state with `api_key_set` as a
boolean — the key itself is never echoed back.

**These settings belong to API-key harnesses.** Codex and Hermes read their own
configuration (`~/.codex/config.toml` for Codex); `model` here does not affect
them. The UI hides these fields for a harness that logs in instead.

Settings are in memory: a service restart forgets them.

### `GET /api/v1/models`

Probes an OpenAI-compatible `/models` endpoint and returns
`{"models":["..."]}`. Optional `?base_url=&api_key=`. Returns an empty list
rather than an error when the provider is unreachable or unauthenticated — an
empty picker is the failure you will see, not a 500.

### `GET /api/v1/usage`

Token accounting for the current task, proxy-reported where available and
character-estimated otherwise:

```json
{"turns":1,"toolCalls":0,"toolCallsByName":{},"inputTokensReported":30307,
 "outputTokensReported":10,"contextWindow":32000,"elapsedMs":6338691,"proxyCalls":0}
```

---

## Harnesses

### `GET /api/v1/harness`

```json
{"selected":"codex","requires_api_key":false,
 "available":["pi","hermes","codex","omarchy"],
 "harnesses":[{"name":"codex","installed":true,"version":"codex-cli 0.171.0",
               "state":"ready","account":"Logged in using ChatGPT","login":"chatgpt"}],
 "mcp_bundle":true}
```

`state` is `ready`, `needs login`, or `not installed`. `requires_api_key` tells a
UI whether to nag for a key at all — false means the harness authenticates
itself.

### `POST /api/v1/harness`

```json
{"harness":"codex"}
```

Writes `AGENT_HARNESS` to the agent's `agent.env` and **restarts the service**, so
the socket drops right after the response. `400` for an unknown or uninstalled
harness.

### `POST /api/v1/harness/codex/login` · `GET /api/v1/harness/codex/login`
`POST` starts a device-code login and returns `{"status":"started"}` (or
`{"status":"ready"}` if already logged in). `GET` is the poll target:

```json
{"state":"needs login","ready":false,"url":"https://auth.openai.com/codex/device",
 "code":"ABCD-12345","log":"…"}
```

Poll until `ready` — the code appears a second or two after the POST, and the
state flips once the user finishes in the browser. Codes expire.

### `GET /api/v1/harness/model` · `POST /api/v1/harness/model`

Only for a harness that owns its configuration (Codex today). The catalog is read
from the installed binary — `codex debug models` — so a model released after this
build still appears:

```json
{"harness":"codex","available":true,
 "models":[{"slug":"gpt-6.2-sol","display_name":"GPT-6.2-Sol",
            "description":"…","default_effort":"medium",
            "efforts":["low","medium","high","xhigh","max","ultra"]}],
 "current":{"model":"gpt-6-luna","effort":"medium","service_tier":"standard",
            "config_path":"/home/omarchy/.codex/config.toml"}}
```

`{"available":false}` for a harness without a picker. `current.model` is `null`
when nothing is pinned and the account default applies.

`POST {"model":"gpt-6-luna","effort":"medium"}` writes both keys into
`~/.codex/config.toml` and returns `{"status":"ok","current":{…}}`. It applies to
the **next turn** — the running turn keeps what it started with.

Both fields are validated against the catalog: an unknown slug is a `400` with the
list of usable slugs, and an effort the model does not offer is a `400` with that
model's levels. The levels genuinely differ — `ultra` exists on `gpt-6.2-sol` and
not on `gpt-6-luna` — so a picker must rebuild its effort list when the model
changes.

---

## Sessions and transcripts

### `GET /api/v1/sessions?limit=50`

The list, newest activity first. `status` is `idle`, `running` or `background`
(a detached turn). `active` marks the session a new prompt belongs to.

```json
{"sessions":[{"id":"545d84f5-…","name":"database-manager plugin",
              "harness":"codex","started_at":"…","updated_at":"…",
              "messages":14,"preview":"I'd like to create a plugin for…",
              "status":"idle","active":true}]}
```

`name` is the user's, or the first user message if they never named it. `preview`
is the first ~120 characters of that message.

### `POST /api/v1/sessions` `{name?}`

Creates a session and makes it current.

```json
{"status":"ok","session":{"id":"…","name":null,"harness":null,"resume":{},"…"}}
```

`POST /api/v1/new-session` is an alias that the UI and older clients use; it also
kills any running turn and returns `session_id`.

### `POST /api/v1/sessions/:id/activate`

Makes an existing session current. The next prompt resumes **its** harness thread.

`409` while a turn runs in another session:

```json
{"error":"a turn is running in another session",
 "busy":{"session_id":"…","name":"…"},"options":["stop","detach","cancel"]}
```

Send `{"force":true}` to mean *stop it and switch* (the turn is killed), or call
`POST /api/v1/abort {"mode":"detach"}` first to keep it running and then activate.

### `PATCH /api/v1/sessions/:id` `{name}` · `DELETE /api/v1/sessions/:id`

Rename; and delete the record, the transcript and the resume entry **from disk**.
The agent's work — files, deliverables, the guest — is untouched. `404` when the id
is unknown, `409` while that session has a running turn.

### `GET /api/v1/sessions/current`

`{"session":{…}}`, or `{"session":null}` after a boot and before the first message:
a restart deliberately does not adopt the previous conversation.

### `GET /api/v1/sessions/:id/messages`

The transcript as logged — user and assistant messages — with `ts`, `role`,
`content`.

## Deliverables

### `GET /api/v1/deliverables`

```json
{"deliverables":[{"filename":"omarchy-database-manager.tar.gz",
                  "description":"…","created_at":"2026-11-20T07:48:59.398Z"}]}
```

### `GET /api/v1/deliverables/:filename`

Streams the file as an attachment. `404` if missing; `409` if the extension lies
about the content type (a `.png` that is not an image is refused rather than
served).

### `DELETE /api/v1/deliverables/:filename`

```json
{"status":"deleted","filename":"…"}
```

Idempotent: deleting a file that is already gone still returns `deleted`.

---

## Websocket

### `GET /ws/events`

The socket the UI lives on. Frames are JSON objects with a `type`:

| type | carries |
| --- | --- |
| `chat_message` | a user or assistant message (`content`, `role`) |
| `agent_delta` | streamed text as it is generated |
| `agent_log` | operator-visible log lines, including `[preflight]`, `[ABORTED]` |
| `agent_done` | turn finished (`code`) — `-1` means aborted |
| `agent_error` | the failure, in words meant for a person |
| `task_usage` / `proxy_usage` | token accounting updates |
| `deliverable_saved` | a file was written to deliverables |
| `plan_resolved` | a plan was approved or denied |
| `subagent_*` | run started, step done, output, tool, log, run done |
| `llm_status` | provider reachability changes |
| `chat_tool_hint` | a hint about a tool the agent could use |
| `session_changed` | a new session was created |
| `session_queued` | a prompt is waiting behind a detached turn (`ahead`, `started`) |
| `agent_detached` | a turn was detached and continues in its own session |

Every event carries `session_id` while a turn is running, so a client showing one
session can ignore another's detached turn. A client that only polls the REST
endpoints will see no output at all; the conversation *is* the socket.

### `POST /api/v1/prompt` while another session is detached

Returns `202` and `{"status":"queued","ahead":1}` instead of injecting the prompt
into the running turn — one turn drives the machine at a time.

### `GET /ws/upload`

Binary upload channel used by the UI for attachments. Text frames carry control
messages (`upload_start` with `filename`/`size`/`totalChunks`, then `upload_end`);
binary frames are appended in order. Replies are `chunk_ack`, `upload_complete`
(with the final `filename`) or `upload_error`.

Files land in `$HOME/uploads` inside the guest — `~/uploads` to the agent — which
is on the home volume, so uploads survive a rebake. The name is basenamed and
reduced to `[A-Za-z0-9._-]`, and a name already in use becomes `name (2).ext`
(compound suffixes such as `.tar.gz` stay whole) rather than overwriting: the
`upload_complete` frame reports the name actually written.

### `GET /api/v1/state`

The state manifest. Returns `{state, drift, baseline}`: `state` is the
materialised view (later event per area/key), `drift` is the difference between
the current inventory and the baseline, `baseline` says when it was taken and
which image it describes.

`POST /api/v1/state` records an entry — `{area, key, value, why, verify?,
artifact?}` — and returns `400` with the reason when `why` is missing or the value
looks like a credential. `POST /api/v1/state/baseline` retakes the baseline
(`{force: true}` to do it unconditionally). `check` never retakes a stale baseline
for you — a report that rewrites its own reference is a report that always says
"no drift".

### `GET /desktop/`

The noVNC viewer for the guest's Wayland session (wayvnc). `GET /` on the same
port serves the chat UI.
