# ![Fauxmarchy](services/public/fauxmarchy-wordmark.png)

**Give your agent a computer of its own, without giving it yours.**

If you use an AI coding agent to develop software, you have probably encountered
a problem that better models do not solve: the agent needs somewhere to do its
work. It needs to install software, change settings, run applications, test the
results, and sometimes break things. Your daily workstation is rarely the best
place for that experiment.

Fauxmarchy builds on Mintplex Labs' [Open Computer](https://github.com/Mintplex-Labs/open-computer):
give an agent its own computer. Fauxmarchy brings that idea to Omarchy on
your Linux workstation. We call each separately managed computer an
**instance**. It has a real desktop, a shell, a browser, its own persistent home volume and
a choice of agent harness. You can use the same desktop as the agent, inspect
what it has done, or operate the instance from the host without involving a model.

The interesting part is what happens next. An agent's computer need not remain
the computer you originally gave it. As the agent learns a particular job, you
can turn the software, skills, integrations, configuration and checks that make
it useful into a shareable recipe. Another developer can reconstruct those
capabilities in a separate instance, with a fresh personal state.

You can share what an agent has become without sharing everything it has done.

## If you develop Omarchy

Consider a change to an Omarchy setup script, a key binding, a plugin or an
application integration. Instead of trying it on your own desktop, give an
agent a dedicated instance in which to implement it. Give a second instance
the same starting image and ask it to test the candidate change independently.

You can watch either desktop, open a shell, inspect the evidence, or take
over yourself. A useful test environment can become a recipe that another
maintainer can use to reconstruct the environment rather than following
a long series of manual setup instructions.

Fauxmarchy's instance is based on a pinned Omarchy image, but its provisioning
adapts the desktop and services for agent use. Tests that depend on stock
Omarchy's exact configuration, physical hardware, boot or graphics behavior
still need appropriate independent validation. Fauxmarchy complements those
tests; it does not replace them.

## What you can do with it

- Develop and test software in separate, real Linux workstations without
  turning your host into an experimental system.
- Maintain a dedicated agent for a project, with its tools and working files
  still there when you return.
- Reproduce a desktop or application defect in a fresh instance, then test a fix
  against the same starting image.
- Give a reviewer an independent environment rather than asking the agent
  that wrote the code to pronounce it correct.
- Share a developed agent's selected capabilities as a versioned Git
  repository, with checks that run in the recipient's instance.

Read [Using Fauxmarchy](docs/using-fauxmarchy.md) for practical workflows,
including a worked Omarchy development example and the recipe lifecycle.

## How it works

QEMU/KVM instances share a provisioned Omarchy base image. Each has
its own writable system overlay, home volume, SSH key and agent state.
Hyprland and Wayland provide the desktop; wayvnc and noVNC let you view and
operate it through a browser. The normal graphical path requires virgl.

Inside the instance, the interface service provides desktop, structured browser,
native-application, vault and deliverable tools. Choose Codex, Hermes, Pi or
Omarchy native (the agent selected within that instance's Omarchy
installation). A host CLI manages the instances, and the optional
[fauxmarchy-plugin](https://github.com/benJephunneh/fauxmarchy-plugin) provides
access from the Omarchy bar.

These are separate instance environments, not a guarantee that every action is
safe. Network access, account permissions, provider billing and any external
services you connect still have real consequences.

## Install and use

You need a Linux host with KVM and a DRM render node, QEMU, curl, OpenSSH,
socat, ImageMagick, Node.js and npm. Fauxmarchy currently targets x86-64
Linux/KVM, not macOS, Windows, aarch64 or EFI.

```bash
git clone https://github.com/benJephunneh/fauxmarchy.git
cd fauxmarchy
bash scripts/bootstrap.sh
```

The bootstrap builds the CLI in the checkout. Run `./fauxmarchy` directly or
use the installed `fauxmarchy` command. The examples below use `fauxmarchy`
on your PATH; substitute `./fauxmarchy` in a checkout. The former `./open-computer` entry
point delegates to the same CLI for compatibility. See the
[identity and compatibility notes](docs/identity.md) for retained identifiers.

Prepare the shared image once:

```bash
./fauxmarchy image build
```

This fetches and verifies the image pinned in
[`master/image.json`](master/image.json) if needed and provisions it.
You do not rebuild the image for each instance. Support for multiple Omarchy
versions is planned: existing instances retain their exact provisioned base
image, and a new instance can use another version without replacing it. The
current single-image implementation is described in the transition guide.

```bash
fauxmarchy create dev
fauxmarchy open dev
```

Creating an instance does not load it. Opening it loads it if necessary
and presents its desktop. If you want both operations at once, use
`fauxmarchy create dev -o` instead. Use `-l` to create and load without
opening a window. Existing names are not overwritten.

Codex is the current default for newly created instances. Choose another
with `--harness native|pi|hermes|codex`, and authenticate inside the instance
when necessary. `native` is stored as the compatible guest value `omarchy`.

```bash
fauxmarchy list
fauxmarchy ssh dev 'uname -a'
fauxmarchy unload dev
fauxmarchy load dev
```

Closing the desktop window does not unload the instance. Unloading it
preserves its files, software, configuration and recorded state. Graphics
mode is a persistent instance preference: choose `-g gl`, `-g vnc` or
`-g none` on creation or loading. A loaded instance cannot change mode.
Opening uses the saved mode and never restarts the instance. `none` disables
QEMU's physical display; the forwarded HTTP interface can still be opened, but
it is not evidence of a physical guest desktop. `fauxmarchy --help` is the command
overview; `fauxmarchy help create` explains creation in detail. In the
revised interface, [the CLI reference](docs/cli-reference.md) supplies
that detailed help.

## Share an agent you have developed

Install the tools you need in an instance. Develop its workflow. Deliberately
select the capabilities that belong in the shared environment. Then export:

```bash
fauxmarchy recipe export dev ./recipes/developer
fauxmarchy recipe check ./recipes/developer
```

Review the directory, including its manifest, selected files, unresolved
requirements and verification commands, before sharing it. Put the reviewed
recipe in a Git repository. On another host with a provisioned Fauxmarchy
base, the recipient can clone that repository and create an instance from its recipe:

```bash
fauxmarchy create reviewer -r ./recipes/developer -o
fauxmarchy recipe check ./recipes/developer reviewer
```

The recipient gets a separate instance, not a copy of your home volume or
authentication. Later exports reconcile selected capabilities with the
developed instance. Apply a revised recipe to an existing compatible instance
with `fauxmarchy recipe apply ./recipes/developer reviewer`. It asks for
confirmation after showing additions, replacements and removals when the target
is reachable. A stopped target is loaded before confirmation so the proposal is
based on actual installed state; it remains loaded for the application and
functional verification.
Independently developed personal state stays separate.

A recipe records the Omarchy version on which it was developed. When
multi-version image support is implemented, users may deliberately select
another version and test the result; Fauxmarchy does not maintain a
compatibility matrix.

A recipe is not a universal machine backup. Unsupported selected capabilities
are reported, package versions must be obtainable, and a passing verification
proves only what the checks cover. Review selected file contents before
sharing; do not rely on credential detection alone.

## Preserve an instance

An instance saves its work automatically. To retire one, `fauxmarchy delete dev`
will offer to export a recipe and preserve the home volume before asking for
confirmation. The intended preservation workflow verifies requested exports
before deletion. A preserved home directory contains `home.qcow2` and
`SHA256SUMS`; the image includes the private state journal. No separate state
archive is necessary. Home archives can contain credentials and must be kept
private. Reconstructing recorded system changes on a fresh image requires
additional implementation; a home archive is not a full system-disk backup.

## Documentation

- [CLI reference](docs/cli-reference.md): intended command overview, syntax,
  options, examples and effects.
- [CLI transition](docs/cli-transition.md): existing equivalents, compatibility
  and implementation boundaries.
- [Using Fauxmarchy](docs/using-fauxmarchy.md): development workflows, practical
  examples, what to share and what to keep private.
- [Agent onboarding](docs/agent-onboarding.md): host and instance interfaces,
  harnesses, authentication, browser tools and credential boundaries.
- [Development](DEVELOPMENT.md): installation details, design decisions,
  provisioning, troubleshooting and developer checks.
- [Portable state design](docs/design/state.md): journal, inventory, recipe
  ownership and verification.
- [API](docs/API.md): programmatic instance interaction.

## Attribution and license

Fauxmarchy is an independent project founded on Omarchy. It began as a
derivative of [Mintplex-Labs/open-computer](https://github.com/Mintplex-Labs/open-computer).
Open Computer originated as an AnythingLLM project of Mintplex Labs. The
original idea, architecture and source are credited to Mintplex Labs and its
contributors. Fauxmarchy extends their work. This project is licensed under
[AGPL-3.0](LICENSE).
Copyright notices and corresponding-source obligations remain in force.
