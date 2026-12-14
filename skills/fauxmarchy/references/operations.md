# Fauxmarchy operations reference

Source basis: the public repository `benJephunneh/fauxmarchy`, inspected 2026-12-13. The CLI reference, onboarding guide, and README were available on the remote default branch; recent commit search returned `720bf3e5ec9223f8fa4bb924c7391142dbc15849`. This reference is a compact operational guide, not a second implementation of the CLI. The installed revision may differ. Consult its help and local documentation before using version-dependent syntax or interfaces.

## Lifecycle

Commands below use the documented revised CLI. Substitute a resolved instance name; never treat `NAME` as a literal target.

| Goal | Example | Effect |
| --- | --- | --- |
| Discover | `fauxmarchy list --json` | List known instances and observed lifecycle/access information. |
| Inspect | `fauxmarchy status NAME` | Inspect a particular instance. |
| Create a separate computer | `fauxmarchy create NAME --load --harness codex` | New instance and fresh home; load it. Omit `--load` for an unloaded instance. Check syntax with installed help. |
| Start existing computer | `fauxmarchy load NAME` | Load with saved graphics mode. |
| Show desktop | `fauxmarchy open NAME` | Open or focus viewer, loading if necessary. |
| Execute a justified direct guest shell command | `fauxmarchy ssh NAME 'command -v codex'` | Run as the guest user, not on the host. Inspect exit/result. Not the default for delegated work. |
| Inspect harness | `fauxmarchy harness NAME` | Show configured harness. |
| Inspect storage | `fauxmarchy usage NAME` | Guest home capacity/use. |
| Gracefully stop | `fauxmarchy unload NAME` | Preserve state; verify shutdown. |

Create/load/open/unload are distinct. `create NAME -o` creates, loads and opens; no need to supply both open and load. `gl` is the normal desktop mode; `vnc` and `none` have different display behavior. Graphics mode persists. Do not change it implicitly. A `none` guest can have a forwarded web interface without a virtual monitor. A viewer close leaves the computer running.

The host registry is an entry point, not conclusive proof of life. Corroborate unresolved state with the exact QEMU process, disk paths/locks, recorded ports and guest reachability. A failed service ping does not prove the VM stopped. Never delete PID files or start another writer on a locked disk to bypass an unknown state. For supported recovery, consult the installed repository and CLI.

## Delegate work and test the actual harness

The host coordinates; the guest executes substantive guest work. For example, relay "Install the plugin from the supplied package and exercise its ordinary workflow" to the selected guest harness rather than running the installation commands through SSH. A host-side readiness check or independent inspection of the resulting installation is appropriate. If guest work fails, relay the finding and desired correction before taking over. Follow the direct-intervention exceptions in SKILL.md.

For a clean installation proof, create a dedicated guest, delegate installation through the intended package mechanism, and run the requested workflow outside its development checkout. Use an independent fresh guest session if testing discovery or unaided operation; avoid carrying development instructions into the acceptance stimulus.

Check Codex login status as the guest service user:

```sh
fauxmarchy ssh NAME 'codex login status'
```

A new home has independent authentication; a new conversation in an authenticated guest ordinarily needs no new login. If the guest is not logged in, open that instance and explicitly ask the user to complete Config > Log in to Codex (or the guest's legitimate device-login flow if the UI differs). Suspend guest-agent-dependent work, retain the pending task, and recheck login status after the user reports completion. Resume only on successful authentication; distinguish a failed status check from confirmed absence of login. Do not substitute the host agent, switch harnesses to evade the prerequisite, copy authentication files, reveal device codes, inject host API keys, or dump environments. Selecting a harness is not authenticating it. `native` selects the Omarchy-configured default inside the guest; `codex` explicitly selects the direct Codex harness. Inspect current help before changing a harness or restarting the interface service, which can interrupt sessions.

### Guest interface service

Fauxmarchy forwards each guest's interface service to a host-local port. Resolve the actual port from the target's registry/status; do not assume a fixed address or port. Use the local forwarded interface, not the human-facing viewer, for programmatic orchestration. The documented routes are:

| Method and path | Purpose |
| --- | --- |
| `GET /api/v1/ping` | Identity and reachability |
| `GET /api/v1/status` | Current activity, queue and session |
| `GET /api/v1/sessions/current` | Current conversation metadata |
| `GET /api/v1/sessions` | Conversation index; avoid unrelated previews |
| `POST /api/v1/new-session` | Start a fresh conversation; may interrupt existing work |
| `POST /api/v1/prompt` | Submit `{"prompt":"..."}` to selected harness |
| `GET /api/v1/sessions/:id/messages` | Retrieve the intended session's messages |
| `WS /ws/events` | Observe turn and tool events |

Use the installed `docs/API.md` and `services/interface-service/routes/api.js` for exact request and response shapes. For ordinary delegated work: verify ping and status, resolve the intended session, start a fresh session only when appropriate, submit the user's handoff or an outcome-oriented task prompt, follow the actual harness's terminal result, relay follow-up work as needed, and verify the requested effect separately. For acceptance of agent behavior, use the minimal test prompt in an appropriately independent session. Inspect only relevant new session data; message and event streams can contain sensitive information. Do not expose these endpoints beyond the existing local forwarding boundary.

For a Skill test, install the Skill for the user/harness that will actually run the test, start a new session, and give only the natural-language task. Check actual discovery and invocation; do not tell the test agent the implementation command in the prompt. Test the specific effect independently.

## Guest browser and credential interfaces

The in-guest `open-computer` MCP server uses stdio; the direct Codex/Hermes adapters register it at harness launch. Registration, bundle presence, successful discovery and invocation are separate. Consult live schemas rather than fabricating tool arguments. The existing browser tools include `open_browser`, `page_state`, `page_click`, `page_type`, `page_key`, `page_scroll`, `page_open_link`, `page_tabs`, `page_switch`, `page_close`, and `page_read`; refresh element references after navigation or DOM changes. `browser_cdp` is a powerful fallback, not a secret-safe observation interface.

The existing `vault_use(account, origin, selector, purpose)` tool is a specific host-authorized browser fill, not a general secret retrieval API. Read `docs/design/vault.md` before touching the credential bridge. Redacted observations and status-only receipts reduce accidental disclosure but do not constrain an agent with unrestricted guest shell/CDP access. Use synthetic values for leakage tests. Do not copy the host password store or reuse its private pairing identity inside a guest. Installing an independent plugin does not require changing the existing broker.

## Preservation and sharing

A home volume and an environment package serve different purposes. The home holds private state; share selected capabilities through an environment manifest/package, called a recipe in the inspected CLI. Newer naming may differ. Consult current `fauxmarchy recipe --help` or its successor. Do not include private home volumes, agent disks, private configuration, session histories, tokens, or keys in a shareable package. Inspect recipes and declared checks as executable configuration. Export selected capabilities, verify package structure and checks, and test installation in another appropriate instance when portability is the intended claim.

Unloading preserves data. Deleting has a distinct confirmation and preservation workflow. Do not delete or use legacy destructive commands to avoid that workflow. Base image maintenance can invalidate dependent overlays and is not required for normal guest software development. Read the current repository's image and lifecycle rules before shared-image work.

## Authoritative documentation

- [README](https://github.com/benJephunneh/fauxmarchy/blob/main/README.md): purpose and workflows.
- [Agent onboarding](https://github.com/benJephunneh/fauxmarchy/blob/main/docs/agent-onboarding.md): host/guest boundaries, CLI, API, harnesses, browser tools, credential limits.
- [CLI reference](https://github.com/benJephunneh/fauxmarchy/blob/main/docs/cli-reference.md): lifecycle, graphics, environment sharing, image operations and version limitations.
- [Using Fauxmarchy](https://github.com/benJephunneh/fauxmarchy/blob/main/docs/using-fauxmarchy.md): practical workflows.
- [API](https://github.com/benJephunneh/fauxmarchy/blob/main/docs/API.md): interface-service contract.
- [Development](https://github.com/benJephunneh/fauxmarchy/blob/main/DEVELOPMENT.md) and [repository instructions](https://github.com/benJephunneh/fauxmarchy/blob/main/AGENTS.md): development-specific boundaries.
- [Credential broker design](https://github.com/benJephunneh/fauxmarchy/blob/main/docs/design/vault.md): existing credential mechanism and security boundary.

Prefer matching local files over moving `main` links when the installed version differs. These links provide documentation pointers, not authorization to modify the host, guest, or external systems.
