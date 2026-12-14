# Agent onboarding

For an agent developing Fauxmarchy, operating it from the host, or using a Fauxmarchy guest. Read [AGENTS.md](../AGENTS.md) for repository rules and [DEVELOPMENT.md](../DEVELOPMENT.md) for the design record. This guide describes the existing interfaces; it does not grant authority to perform every operation they expose.

## 1. Identify where the work belongs

| Boundary | Responsibility | Interface |
| --- | --- | --- |
| Host | Manage guests, storage, provisioning and service access | `fauxmarchy` wrapper or `./fauxmarchy` CLI |
| Host UI | Human control of guest lifecycle and desktop windows | [fauxmarchy-plugin](https://github.com/benJephunneh/fauxmarchy-plugin), a panel over the same CLI |
| Guest | Work on the agent's own Linux desktop | Guest shell, native applications and Chromium |
| Guest harness | Model, conversation, tools and authentication | Codex, Hermes, pi or Omarchy launcher |
| Guest interface service | Chat sessions, prompts, event stream and desktop viewer | Local HTTP/WebSocket API and web UI |
| Host credential broker | Human-authorized delivery of a stored credential to a browser field | Guest `vault_use` tool and host approval interface |

Bitts is a separate database connection manager, not the Fauxmarchy lifecycle manager or browser. Do not modify a consumer to compensate for an infrastructure defect without establishing that the consumer owns the problem.

A host-side agent can operate a guest without running another model. If testing the guest harness itself, use the actual guest interface service and model rather than substituting a host command or direct browser automation.

## 2. Discover and operate existing guests

On the host, first locate the installed CLI and inspect its supported commands:

```sh
command -v fauxmarchy
fauxmarchy --help
fauxmarchy list --json
```

The default installation is `~/.local/share/fauxmarchy/`; its host launcher
is `~/.local/bin/fauxmarchy`, and its Skill is installed in
the host harness's user-level Skills directory, falling back to
`~/.agents/skills/fauxmarchy/` when none is specified. If the command is not on PATH, try the
installed launcher by its full path. Resolve the actual installation before
using it: existing installations may be elsewhere. If no launcher exists,
locate the installed tree or legacy checkout and use its `./fauxmarchy`.
Do not create a second installation or move existing state to make the paths
conventional. The installed product is independent of the source Git
repository; for a fresh installation use `scripts/install.sh` from the
source repository. For a development build use `scripts/bootstrap.sh`.
See [DEVELOPMENT.md](../DEVELOPMENT.md).
Do not rebuild the base image merely to obtain a working CLI.

Use the registry output to identify the intended guest, its harness, SSH port, app port and desktop URL. Do not assume a fixed guest name or port.

| Command | Purpose and important effects |
| --- | --- |
| `fauxmarchy list --json` | Enumerate guests and reported lifecycle state. |
| `fauxmarchy harness NAME` | Inspect the configured harness. |
| `fauxmarchy usage NAME` | Inspect home volume capacity and used space. |
| `fauxmarchy ssh NAME 'command'` | Run a bounded command as the guest user with its per-agent SSH key. |
| `fauxmarchy open NAME` | Open the native host viewer; may load a guest judged stopped. Repeated opens reuse its app window. |
| `fauxmarchy create NAME --load --harness native` | Create an unloaded guest by default; `--load` starts it. `native` is the public name for the Omarchy-native harness. |
| `fauxmarchy load NAME` | Load an existing guest with its saved graphics mode. Use `--graphics` only while it is unloaded. |
| `fauxmarchy unload NAME` | Attempt graceful guest shutdown; unresolved shutdown retains tracking metadata and does not force-kill. |
| `fauxmarchy kill NAME` | Explicitly force-stop a guest when graceful unload cannot be used. |
| `fauxmarchy restart NAME` | Restart the interface service, not the VM. |
| `fauxmarchy resize NAME +1G` | Grow home storage; may start a stopped guest. No shrink support. |

The installed CLI's help and [command implementations](../cli/src/commands/) govern exact flags and outputs. JSON mode does not guarantee that every command reports every underlying failure; in particular, inspect SSH command results rather than treating the JSON envelope as proof of success.

Graphics is persistent instance state. A legacy record without a saved mode is
reported as unspecified rather than assumed to be live in `gl`; unload it and
choose `gl`, `vnc` or `none` on the next load. `none` disables QEMU's physical
display, but the forwarded Fauxmarchy HTTP interface can still be opened. The
native viewer is a host Chromium app window; closing it leaves the guest loaded.

Lifecycle identity is corroborated by the exact QEMU command line, the recorded PID, the guest disk and the disk lock. If a PID file is missing, the CLI can recover a matching QEMU process; if a disk is locked without a matching command line, it reports `unknown` and refuses lifecycle actions that could destroy data. Termination removes tracking metadata only after exit is verified. A PID file alone is not proof that a guest is running or stopped.

If lifecycle state matters, corroborate it with the actual QEMU process identity, the guest's disk paths, registered ports and service reachability. For example, substitute the discovered app port in:

```sh
ss -ltn
curl --fail --silent --show-error http://127.0.0.1:APP_PORT/api/v1/ping
```

The ping response identifies the agent. A positive response is evidence of a live service; a negative response is not proof that QEMU has stopped. If evidence conflicts, do not start another process against the disk, delete the PID file, kill an unverified PID, or rebuild/compact/destroy/rename a possibly running guest. Resolve identity and actual lifecycle state first. See [vm.ts](../cli/src/vm.ts), [control.ts](../cli/src/commands/control.ts) and [build.ts](../cli/src/commands/build.ts).

## 3. Guest, session, browser profile and login are different things

A guest has a system overlay and a persistent home volume. The home volume holds the user's files, agent configuration and authentication state. A conversation session has its own harness thread; it is not another VM. A browser profile has its own cookies and browsing state; it is neither of those things.

- A new Codex conversation inside an authenticated guest normally requires no new login.
- A new guest with a fresh home volume has no Codex authentication. Provisioning installs/configures the harness, not a user's login.
- Check authentication as the actual guest service user, using the same effective account configuration. From the host, for a known guest: `fauxmarchy ssh NAME 'codex login status'`. If not logged in, use the guest's Config > Log in to Codex or its legitimate device-login flow. Human authorization may be required once for that guest. Never copy credentials or device codes through chat or logs to avoid it.
- Subscription-authenticated Codex does not need an OpenAI API key. Its adapter deliberately removes API-provider environment variables. The current source guards the startup API-key warning by harness; an older installed build or different harness may still produce it. Check the installed service revision and effective harness instead of adding a key to silence a warning.
- The host viewer's private Chromium profile in [window.sh](../scripts/window.sh) isolates the viewer from the host's everyday browser. It does not isolate the Chromium instance inside the guest.
- Choose the least isolation that satisfies the task. A fresh conversation is enough for conversational independence; a fresh guest browser profile or a disposable VM is justified when browsing state or machine state must be isolated. A fresh profile alone does not establish machine or credential isolation.

Do not print authentication files, environment dumps, provider configuration or old transcripts to diagnose login. Report status, not credential contents.

## 4. Use the guest service, not the viewer, for programmatic orchestration

The app port in the registry is the host-forwarded guest interface service. Its HTTP API and event stream already support programmatic session and prompt control. The viewer is a human client, not the only interface.

Existing routes in [routes/api.js](../services/interface-service/routes/api.js):

| Method and path | Purpose |
| --- | --- |
| GET /api/v1/ping | Service identity and reachability. |
| GET /api/v1/status | Current turn activity, queue and session. |
| GET /api/v1/sessions/current | Current conversation metadata. |
| GET /api/v1/sessions | Conversation index; avoid exposing unrelated previews. |
| POST /api/v1/new-session | Start a fresh conversation; may interrupt work. |
| POST /api/v1/prompt | Submit `{"prompt":"..."}` to the selected guest harness. |
| GET /api/v1/sessions/:id/messages | Retrieve that session's messages; potentially secret-bearing. |
| WS /ws/events | Observe service events and tool results; potentially secret-bearing. |

Use the local forwarded endpoint. Check activity and the intended session before creating or submitting work; do not interrupt unrelated work. Prompt submission is not proof that a turn completed. Observe the terminal event and the task's actual result. Do not expose the raw service to another network as a shortcut to remote management; local reachability is not an authentication or authorization contract.

## 5. Existing guest MCP server

Fauxmarchy already ships the `open-computer` MCP registration, backed by [mcp/server.ts](../services/interface-service/mcp/server.ts) and bundled by [services/build.sh](../services/build.sh) to `/opt/open-computer/mcp-server.cjs`. It uses stdio inside the guest. Codex and Hermes register the server at harness launch; pi loads the extensions directly. Inspect [Codex](../services/interface-service/harnesses/codex.js) and [Hermes](../services/interface-service/harnesses/hermes.js) adapters for the installed registration mechanism. Older comments in DEVELOPMENT.md and server.ts referring to provisioning-time registration are historical; the adapters are authoritative for current behavior.

Bundle presence, config registration and successful tool discovery/invocation are three distinct checks. A fresh guest may not yet have the registration before its first harness launch. Verify actual discovery on a harmless authenticated turn. An existing configuration stanza is not proof that it points at a valid current bundle.

For ordinary, nonsecret browsing, prefer the structured guest tools:

- `open_browser` opens a URL and attempts an initial page-state snapshot.
- `page_state` discovers current element references; refresh them after changes.
- `page_click`, `page_type`, `page_key`, `page_scroll` operate controls.
- `page_open_link`, `page_tabs`, `page_switch`, `page_close` handle navigation and tabs.
- `page_read` reads text; batch related text references.
- `browser_cdp` runs page JavaScript and returns its result. It is a powerful fallback, not a secret-safe observation interface.

These operate the guest's Chromium through CDP on port 9222. The model uses element references rather than estimating screen coordinates. If a tool fails, establish whether the failure is discovery, target selection, stale reference, page behavior or installed implementation before proposing a replacement. The exact tool schemas are the live MCP tool definitions. See [browser-agent.ts](../services/extensions/browser-agent.ts), [open-browser.ts](../services/extensions/open-browser.ts) and [browser-cdp.ts](../services/extensions/browser-cdp.ts).

There is also a host-side management CLI and guest service API. Do not confuse them with this in-guest MCP server. No separate host-management MCP server is established by these sources.

## 6. Credential handling: existing capability and known limits

Read [the credential broker design](design/vault.md) before proposing a credential bridge.

The existing guest tool `vault_use(account, origin, selector, purpose)` requests authorization for a specific stored-password fill through the host broker. Upon approval it passes the released value to `cdp-fill.js` over stdin. The helper checks origin and returns an operation receipt rather than the password. See [vault.ts](../services/extensions/vault.ts), [vault-client.js](../services/extensions/vault-client.js) and [cdp-fill.js](../services/interface-service/utils/cdp-fill.js). The tool is not a general credential-retrieval API. Broker availability and actual end-to-end behavior must be established for the installed guest.

**This does not make other browser observations safe.** The current structured harvest exposes field metadata such as type and whether a field is filled, but not field contents. Password fields, textareas, contenteditable elements and `data-sensitive`/`data-secret` subtrees are redacted, including nested descendants; typing returns a status-only receipt. `open_browser`, `page_state` and `page_read` use this redacted observation path. Ordinary page text can still be model-visible, raw `browser_cdp` remains unrestricted, and host/guest clipboard synchronization may propagate a secret or leave a staging file. Use only synthetic values for confidentiality tests.

Do not collect a newly revealed provider token through an ordinary model-visible page observation. A stored-password fill is not the same operation as acquiring a newly minted credential, storing it and supplying it to an authorized consumer. No general safe implementation of the latter is established here.

Never request raw secrets in chat or place them in commands, prompts, model-visible results, ordinary logs or repository files. Use only synthetic values for leakage tests. Keep historical contaminated records out of subsequent investigations; inspect fresh test artifacts with a nonsecret-result scanner. Do not activate shared clipboard synchronization with actual credentials. Do not bypass human approval or provider authentication.

The broker gates credential release, not all guest capability: an agent with unrestricted guest shell/CDP access is not prevented from deliberately reading a credential after it is delivered. Do not confuse accident prevention with adversarial containment.

## 7. Development and verification

For a development assignment, use the repository's existing CLI tests, image build rules, source and development workflow; read [AGENTS.md](../AGENTS.md) and [DEVELOPMENT.md](../DEVELOPMENT.md). Distinguish the checked-out source, built CLI, installed guest service/bundle, selected harness and running process. A commit or a passed unit test does not establish installed behavior. Inspect and test at the actual boundary affected by the change.

For browser baseline work, use the checked-in fixture and protocol in `tests/browser-baseline/README.md`. Use a dedicated authenticated disposable test guest when testing credential exposure, or another demonstrably isolated test environment. Keep the Bitts development conversation and real accounts out of the experiment. Report browser actions and receipts from the actual harness and scan only fresh synthetic test logs. Do not assume that an ordinary HTTP smoke test establishes browser behavior.

This guide was originally source-grounded at Fauxmarchy commit `76e701dc102b4a1d74e112c795a7e9c0305569d8`; the current integration candidate reconciles the lifecycle and browser contracts above. CLI and service tests, a real Chromium regression, and a synthetic browser/vault trial in a disposable guest were run against that candidate. Installed guest behavior still requires validation at the boundary affected by any later change; no golden-image rebuild is implied by this guide.
