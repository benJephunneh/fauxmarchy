# Product identity and compatibility

Fauxmarchy is the independent Linux/KVM project founded on Omarchy. Its upstream
origin is Mintplex Labs' [Open Computer](https://github.com/Mintplex-Labs/open-computer),
originally an AnythingLLM project. The original source, authors and history remain
credited; [LICENSE](../LICENSE) is the unchanged AGPL-3.0 license. Rebranding is
not a change in ownership of upstream copyright or an assertion of endorsement.
Preserve applicable notices, modified-work identification and corresponding-source
obligations. A private repository link by itself is not a substitute for supplying
corresponding source when the license requires it.

## Canonical names

- Source checkout: any directory; `./fauxmarchy` is a tracked symlink to `cli/dist/fauxmarchy`.
- Built bundle: `cli/dist/fauxmarchy.js`; npm package `@fauxmarchy/cli`.
- Default installation: `~/.local/share/fauxmarchy/`, independent of the source Git repository.
- Installed command: `~/.local/bin/fauxmarchy` (on PATH, `fauxmarchy`).
- Host-side Skill: `fauxmarchy/` under the host harness's user-level Skills directory, with `~/.agents/skills/` as the fallback.
- Host settings: `FAUXMARCHY_` prefix. An explicitly supplied canonical value
  takes precedence over the corresponding `OPEN_COMPUTER_` value.

| Canonical host setting | Legacy fallback |
| --- | --- |
| FAUXMARCHY_BASE_DIR | OPEN_COMPUTER_BASE_DIR |
| FAUXMARCHY_UNPACKED_DIR | OPEN_COMPUTER_UNPACKED_DIR |
| FAUXMARCHY_AGENTS_DIR | OPEN_COMPUTER_AGENTS_DIR |
| FAUXMARCHY_HOME_DISK_SIZE | OPEN_COMPUTER_HOME_DISK_SIZE |
| FAUXMARCHY_CHANNEL | OPEN_COMPUTER_CHANNEL |
| FAUXMARCHY_FORWARDS | OPEN_COMPUTER_FORWARDS |
| FAUXMARCHY_RENDER_NODE | OPEN_COMPUTER_RENDER_NODE |
| FAUXMARCHY_SSH_CONFIG | OPEN_COMPUTER_SSH_CONFIG |
| FAUXMARCHY_AGENTMAIL_KEY | OPEN_COMPUTER_AGENTMAIL_KEY |

Inside the guest, `FAUXMARCHY_AGENT_ENV` takes precedence over the legacy
`OPEN_COMPUTER_AGENT_ENV` override when both are nonempty. Existing guest files
and default locations are unchanged.

The image and registry locations are not changed by choosing the new spelling
or by adopting the default installation convention. Do not supply a different
location by accident when upgrading. See [existing installations and
relocation](../DEVELOPMENT.md#existing-installations-and-relocation).

## Deliberately retained legacy names

| Boundary | Reason |
| --- | --- |
| `./open-computer`, `cli/dist/open-computer`, `cli/dist/open-computer.js`, npm legacy bin | Compatibility with old installed wrappers, scripts and direct bundle invocation. All point to the canonical implementation. |
| `/opt/open-computer`, `open-computer.service`, mount and health units, `open_computer_service` QEMU mount tag | Existing baked guests and host tooling share these exact names. A guest migration/rebake is a different task. Descriptions and messages can use Fauxmarchy now. |
| `/etc/open-computer/image` | Existing image identity stamp; changing it without a coordinated reader/writer transition would break state and base identity checks. |
| `~/.local/state/open-computer` | Existing harness and session metadata; do not strand session history by changing its path. |
| MCP registration `open-computer`, server identifier `open-computer-desktop`, `OPEN_COMPUTER_MCP`, Hermes session source | Existing Codex/Hermes configurations and tool identities. Avoid duplicate registrations or loss of existing session identity. |
| `/tmp/.open-computer-active-tab` | Shared active-tab selection between browser extensions; keep mixed service artifacts interoperable. |
| `_openComputerAgentUrl`, `open-computer:desktop-focus` | Compatibility with previously loaded parent/child browser pages and injected URLs; new UI accepts both spellings. |
| Legacy command examples, tests, archive/format identifiers and design records | Explicitly describe or prove compatibility or preserve historical evidence. |
| Mintplex Labs, Open Computer, AnythingLLM | Accurate upstream credit, historical identification, original URLs and required legal notices. |

Older `oc-*` tools, disk labels, state formats, protocol fields and paths likewise
remain where they are functional contracts rather than product branding. This
revision does not migrate or rebuild existing guests. The vault user-unit
source template uses the default installed product path; for custom
installations, adjust the path to the actual product location.
Already-installed units are not changed. The new names become
visible inside a guest when its service artifacts are appropriately updated;
renaming source files does not retroactively modify installed images.

## Removed inherited artifacts

- `assets/OPEN_COMPUTER.png`, `master/setup/favicons/anythingllm.png`,
  `services/public/anythingllm-wordmark.png`: obsolete upstream graphics.
- `open-computer.cmd` and inherited `scripts/bundle-base-image.*`,
  `scripts/fetch-base-image.*`, `scripts/fetch-debian-iso.*`: unsupported
  Windows, EFI and Debian image tooling. In particular, the old download scripts
  targeted the upstream CDN rather than the pinned Omarchy image.

The active wordmark is `services/public/fauxmarchy-wordmark.png`, shared with the
README. Git history is not rewritten. Run `python3 scripts/audit-identity.py` in a
checkout to inventory residual names and detect references to removed assets and
scripts. Its output lists matches for review rather than claiming that every
legacy spelling is a defect.
