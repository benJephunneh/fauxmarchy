# Fauxmarchy

**Give your agent a computer of its own, without giving it yours.**

If you use an AI coding agent to develop software, you have probably encountered
a problem that better models do not solve: the agent needs somewhere to do its
work. It needs to install software, change settings, run applications, test the
results, and sometimes break things. Your daily workstation is rarely the best
place for that experiment.

Fauxmarchy gives an agent its own Omarchy computer on your Linux workstation.
It has a real desktop, a shell, a browser, its own persistent home volume and
a choice of agent harness. You can use the same desktop as the agent, inspect
what it has done, or operate the guest from the host without involving a model.

The interesting part is what happens next. An agent's computer need not remain
the computer you originally gave it. As the agent learns a particular job, you
can turn the software, skills, integrations, configuration and checks that make
it useful into a shareable recipe. Another developer can reconstruct those
capabilities in a separate guest, with a fresh personal state.

You can share what an agent has become without sharing everything it has done.

## If you develop Omarchy

Consider a change to an Omarchy setup script, a key binding, a plugin or an
application integration. Instead of trying it on your own desktop, give an
agent a dedicated guest in which to implement it. Give a second guest the same
starting image and ask it to test the candidate change independently.

You can watch either desktop, open a shell, inspect the evidence, or take
over yourself. A useful test environment can become a recipe that another
maintainer installs rather than a long series of setup instructions that
someone must reconstruct by hand.

Fauxmarchy's guest is based on a pinned Omarchy image, but its provisioning
adapts the desktop and services for agent use. Tests that depend on stock
Omarchy's exact configuration, physical hardware, boot or graphics behavior
still need appropriate independent validation. Fauxmarchy complements those
tests; it does not replace them.

## What you can do with it

- Develop and test software in separate, real Linux workstations without
  turning your host into an experimental system.
- Maintain a dedicated agent for a project, with its tools and working files
  still there when you return.
- Reproduce a desktop or application defect in a fresh guest, then test a fix
  against the same starting image.
- Give a reviewer an independent environment rather than asking the agent
  that wrote the code to pronounce it correct.
- Share a developed agent's selected capabilities as a versioned Git
  repository, with checks that run in the recipient's guest.

Read [Using Fauxmarchy](docs/using-fauxmarchy.md) for practical workflows,
including a worked Omarchy development example and the recipe lifecycle.

## How it works

QEMU/KVM guests share a pinned, provisioned Omarchy base image. Each has
its own writable system overlay, home volume, SSH key and agent state.
Hyprland and Wayland provide the desktop; wayvnc and noVNC let you view and
operate it through a browser. The normal graphical path requires virgl.

Inside the guest, the interface service provides desktop, structured browser,
native-application, vault and deliverable tools. Pi, Codex, Hermes and
Omarchy's native agent launcher are supported harness choices. A host CLI
manages the guests, and the optional
[fauxmarchy-plugin](https://github.com/benJephunneh/fauxmarchy-plugin) provides
access from the Omarchy bar.

These are separate guest environments, not a guarantee that every action is
safe. Network access, account permissions, provider billing and any external
services you connect still have real consequences.

## Install and start

You need a Linux host with KVM and a DRM render node, QEMU, curl, OpenSSH,
socat, ImageMagick, Node.js and npm. Fauxmarchy currently targets x86-64
Linux/KVM, not macOS, Windows, aarch64 or EFI.

```bash
git clone https://github.com/benJephunneh/fauxmarchy.git
cd fauxmarchy
bash scripts/bootstrap.sh
./open-computer build
./open-computer start myagent
```

The build fetches and verifies the image pinned in
[`master/image.json`](master/image.json) and provisions it. Build only when
needed: replacing the shared base image requires every agent to be stopped.
Starting another agent on an already provisioned base does not require a
rebuild.

The default new-agent harness is Codex. Complete the harness login in the
guest if required. The start command opens a viewer by default; use
`--no-window` to start without it. Use `./open-computer list` to find the
guest's actual desktop URL.

The examples below use the optional `fauxmarchy` wrapper normally installed
at `~/.local/bin/fauxmarchy`. If you have not installed that wrapper, use
`./open-computer` from the Fauxmarchy checkout instead.

```bash
fauxmarchy list
fauxmarchy open myagent
fauxmarchy ssh myagent 'uname -a'
fauxmarchy down myagent
fauxmarchy up myagent
```

## Share an agent you have developed

Install the tools you need in a guest. Develop its workflow. Deliberately
select the capabilities that belong in the shared environment. Then export:

```bash
fauxmarchy recipe init myagent ./recipes/myagent
fauxmarchy verify ./recipes/myagent
```

Review the directory, including its manifest, selected files, unresolved
requirements and verification commands, before sharing it. Put the reviewed
recipe in a Git repository. On another host with a provisioned Fauxmarchy
base, the recipient can clone that repository and install it:

```bash
fauxmarchy install ./recipes/myagent reviewer
fauxmarchy verify ./recipes/myagent reviewer
```

The recipient gets a separate agent, not a copy of your home volume or
authentication. Later exports reconcile selected capabilities with the
developed guest. Updates are limited to the same recipe identity and its
owned files; independently developed personal state stays separate.

A recipe is not a universal machine backup. Unsupported selected capabilities
are reported, package versions must be obtainable, and a passing verification
proves only what the checks cover. Review selected file contents before
sharing; do not rely on credential detection alone.

## Documentation

- [Using Fauxmarchy](docs/using-fauxmarchy.md): development workflows, practical
  examples, what to share and what to keep private.
- [Agent onboarding](docs/agent-onboarding.md): host and guest interfaces,
  harnesses, authentication, browser tools and credential boundaries.
- [Development](DEVELOPMENT.md): installation details, design decisions,
  provisioning, troubleshooting and developer checks.
- [Portable state design](docs/design/state.md): journal, inventory, recipe
  ownership and verification.
- [API](docs/API.md): programmatic guest interaction.

## Attribution and license

Fauxmarchy is an independent project founded on Omarchy. It began as a
derivative of [Mintplex-Labs/open-computer](https://github.com/Mintplex-Labs/open-computer).
The original architecture and source are credited to Mintplex Labs and its
contributors. This project is licensed under [AGPL-3.0](LICENSE).
Copyright notices and corresponding-source obligations remain in force.
