---
name: fauxmarchy
description: Use Fauxmarchy from the host to give an agent its own Omarchy computer. Invoke when asked to assign or relay work to a guest agent; create, locate, load, open, inspect, operate, or test an instance; develop, install, or test software, plugins, or Skills in a guest; run commands in a guest; use its actual Codex or other harness; or preserve and share an environment. Delegate substantive guest work to the guest harness by default; distinguish host, guest, harness, and session. Use the installed Fauxmarchy CLI, existing instance interface, and documentation. This Skill guides use of Fauxmarchy, not development of Fauxmarchy itself or authority to change the host.
---

# Use Fauxmarchy

Fauxmarchy supplies a separate, recoverable Omarchy computer for an agent. The host agent normally coordinates work and relays handoffs; the guest agent performs work in its own environment. Use the host CLI to manage the computer and the actual guest harness to assign work. A running guest is not necessarily a running agent or a completed task.

## Discover the environment

1. Establish whether the current shell is on the host or inside an existing guest. Do not assume a guest has the host management CLI; use the guest's own tools for work inside it.
2. On the host, locate `fauxmarchy` with `command -v fauxmarchy`. The default launcher is `~/.local/bin/fauxmarchy`, the installation is `~/.local/share/fauxmarchy/`, and the host Skill belongs in the harness's user-level Skills directory (fallback: `~/.agents/skills/fauxmarchy/`). The installed product is independent of the source Git repository. If the launcher is absent, locate the installed tree or legacy checkout and its `./fauxmarchy` wrapper. Existing installations may be elsewhere; do not install a duplicate, relocate existing state, or rebuild the image merely to obtain CLI access.
3. Inspect `fauxmarchy --help`, `fauxmarchy --version` where supported, and `fauxmarchy list --json`. Resolve the intended instance, its actual state, harness, and available ports before acting. Consult `fauxmarchy <command> --help` or `fauxmarchy help <command>` for the installed revision.
4. Prefer the documentation belonging to the installed product: `docs/agent-onboarding.md`, `docs/cli-reference.md`, and `docs/using-fauxmarchy.md`. Read `DEVELOPMENT.md` and `AGENTS.md` before changing Fauxmarchy itself. Use the bundled [operations reference](references/operations.md) for common workflows and source pointers. Installed help and actual behavior govern syntax; the bundled reference is not a promise about every version.

## Delegate by default

When the user assigns substantive work to Fauxmarchy, treat the selected guest harness as the executing agent, not merely a test subject. Development, installation, configuration, troubleshooting, experimentation, and testing are guest work unless the task requires a different boundary. The host agent may contribute directly when justified; do not default to doing the guest's work through SSH.

After establishing guest readiness, the first substantive action for guest work must be a handoff to the actual guest harness. Relay the user's handoff substantially intact when one exists; supply only necessary context, desired outcome, scope, and authority. Let the guest choose implementation and operate its own tools. Do not translate the assignment into a series of host-authored shell commands or perform the implementation before delegating. Follow the guest's result and relay useful follow-up requests to it. A failed guest attempt normally calls for a further handoff, not automatic host takeover.

Use direct host-side commands for:

- Host-only instance lifecycle, harness readiness, session orchestration, and host-specific work.
- Minimal prerequisites the guest cannot establish itself, such as restoring the interface needed to reach the harness or making authorized task material available.
- Independent observation or acceptance verification that does not substitute for the guest's work.
- An exact direct command or intervention explicitly requested by the user, or a necessary bounded intervention after delegation proves unsuitable or cannot proceed. Identify the specific reason before intervening; return substantive guest work to the guest as soon as practical.

Convenience, familiarity, saving a model call, and mere SSH availability do not justify replacing the guest agent. If a missing prerequisite requires human action, obtain it through the normal authorized mechanism rather than silently doing the guest's assignment from the host. Delegation does not enlarge authority over shared files, host state, accounts, or external resources.

## Choose the right boundary

- To inspect or manage instances, use the host CLI.
- To assign work in an instance, submit a handoff to its actual harness using the existing guest interface. See [operations.md](references/operations.md).
- To execute a justified direct guest operation, use `fauxmarchy ssh NAME 'command'`; SSH is not a substitute for delegation.
- To test whether Codex discovers a Skill, chooses a tool, or performs a task, start an actual session of the selected guest harness. Use the existing guest interface service or the guest's native harness, not host-side command execution as a substitute for the agent under test.
- To present the desktop to the human, use `fauxmarchy open NAME`. Closing the viewer is not shutdown.
- To test on a clean machine, use a dedicated instance with a fresh home volume. To test conversational independence, a fresh session in an appropriate existing instance may suffice. Avoid a base-image rebuild for ordinary plugin or application tests.

## Operate and observe

Use the smallest environment that establishes the requested result. Keep changes inside the intended guest. Check storage and harness selection in that guest.

### Guest Codex login prerequisite

Before assigning work to the guest's Codex harness, check authentication as the actual guest harness user with `fauxmarchy ssh NAME 'codex login status'`. A fresh home has no inherited login. If Codex is not authenticated, open the intended instance with `fauxmarchy open NAME` and tell the user: "Please log in to Codex in the Fauxmarchy instance NAME using Config > Log in to Codex. Let me know when you have signed in." Substitute the actual instance name. Suspend work that depends on the guest agent until the user completes login and the guest's authentication status is rechecked successfully. Resume the original task without requiring the user to restate it. If the check fails for an unknown reason, distinguish that from a confirmed missing login. Do not substitute the host's Codex, switch harnesses, copy authentication files, inject host credentials, or expose device codes. Necessary direct guest setup that does not substitute for the guest's assigned work may still proceed within the task's authority.

Before starting or continuing a guest session, identify the instance's forwarded interface endpoint from its registry entry and establish that it is reachable and available for the intended work. Read the API workflow in [operations.md](references/operations.md) when programmatically submitting prompts. Do not interrupt unrelated sessions. Observe terminal completion and the requested external effect or artifact; a successful prompt submission, HTTP response, SSH envelope, or tool registration alone is insufficient.

## Preserve the boundary

Give the guest room to experiment within its authorized, disposable local environment. Do not confuse a recoverable guest with authority over resources that survive its recreation. Use the instance's ordinary package and plugin installation mechanisms when testing installation. Do not rely on a source checkout, host-only paths, or implicit host credentials. For a synthetic test, keep the host and guest state separate and use disposable test fixtures. The guest's existing `open-computer` MCP server is not a host-management API; its browser tools and `vault_use` have specific purposes and security limits. Consult the repository's onboarding guide and `docs/design/vault.md` for credential operations. Do not substitute another broker or expose the guest interface to a wider network.

Keep lifecycle actions proportionate to the task. Resolve uncertain instance identity and disk ownership before mutation. Prefer graceful unload; do not force-stop, delete, or replace shared images as routine troubleshooting. Preserve needed work with the documented environment export or home-volume workflow; do not export secrets or assume an environment package is a backup.

Report the actual instance and harness used, the observed result, relevant remaining state, and any blocked prerequisite. Distinguish work performed by the guest agent from commands executed directly by the host agent. Identify material direct interventions and why delegation was not sufficient; do not claim delegated work if only host commands ran.
