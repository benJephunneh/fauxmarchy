# ![Fauxmarchy](services/public/fauxmarchy-wordmark.png)

**Give your agent its own computer.**

Fauxmarchy stands upon the shoulders of the developers of AnythingLLM at
Mintplex Labs and their work on [Open Computer](https://github.com/Mintplex-Labs/open-computer),
a virtual computer purpose-built for the agent. Whereas Open Computer is
built around Debian, Fauxmarchy is built around [Omarchy](https://omarchy.org),
an opinionated Arch Linux distribution in which the agent features natively.
Much of Fauxmarchy's operation derives from Open Computer; this documentation
concerns the development, management, and sharing of the Omarchy environment.

With Fauxmarchy, you may develop with the agent or develop the agent itself.
Within its own computer, the agent is free to experiment with operating
system features, develop plugins, install software, and test its work by
means of the built-in tools, including an MCP server. From the host, you and
your host-side agent may manage instances through the Fauxmarchy CLI,
preserve their home volumes, and share developed environments with other
developers.

## Ways of working

- [Develop and test software](docs/using-fauxmarchy.md#1-an-alternative-environment-for-omarchy-development)
  in separate instances, with an agent working in each.
- [Reproduce an issue](docs/using-fauxmarchy.md#2-reproduce-an-issue) in a
  separately configured test environment.
- [Develop a specialist](docs/using-fauxmarchy.md#3-develop-a-specialist)
  with its own software, skills, configuration, and working files.
- [Share an environment](docs/using-fauxmarchy.md#4-share-an-environment)
  through an environment package: a manifest, akin to npm's package
  manifest, and the files it declares.
- [Preserve and reuse a home volume](docs/using-fauxmarchy.md#6-preserve-and-reuse-a-home-volume)
  in successive instances, independently of their system disks.
- [Manage instances from the host](docs/using-fauxmarchy.md#7-manage-a-development-environment-from-the-host)
  through the CLI, SSH, or the instance interface API.

## Getting started

Fauxmarchy runs on x86-64 Linux with KVM. The shared Omarchy image is a
4.18 GB download, and instances allocate disk space as they are used.
For a first installation and one modest development instance, allow
about 30 GiB of free host disk space as a planning estimate. See
[host requirements](DEVELOPMENT.md#requirements) and
[disk space](DEVELOPMENT.md#disk-space) for capacities, additional instances,
and temporary storage requirements.

### Installation locations

| Location | Purpose |
| --- | --- |
| `~/.local/share/fauxmarchy/` | Installation checkout, shared image, and instance storage by default |
| `~/.local/bin/fauxmarchy` | Host CLI launcher |
| `~/.agents/skills/fauxmarchy/` | Host-side Codex Skill |

These are the defaults for a new user-level installation. Existing
installations and explicit storage overrides remain valid.

### Install with an agent

Give the following prompt to Codex or another agent with shell access to the
host computer.

> Retrieve Fauxmarchy from https://github.com/benJephunneh/fauxmarchy and install it on this computer, following the repository's installation instructions. Use the default locations for a new installation. Then install the bundled Skill on the host for use in future sessions.
>
> Verify the installation and create a first instance. Open it for me, and if its agent requires authentication, ask me to log in before attempting to use that agent.
>
> Preserve any existing Fauxmarchy instances and personal data. Tell me when the first instance is ready to use.

### Install manually

If Fauxmarchy is already installed, locate that installation and inspect its
instances and image state before making changes. Do not create a second
installation or move existing state merely to adopt the default paths.
See [existing installations](DEVELOPMENT.md#existing-installations-and-relocation).

On a fresh installation:

```bash
mkdir -p "$HOME/.local/share"
git clone https://github.com/benJephunneh/fauxmarchy.git "$HOME/.local/share/fauxmarchy"
cd "$HOME/.local/share/fauxmarchy"
bash scripts/bootstrap.sh
bash scripts/install-skill.sh
./fauxmarchy image build
./fauxmarchy create dev -o
```

Bootstrap builds the CLI and installs the host launcher at
`~/.local/bin/fauxmarchy` when run from the default installation.
Use `fauxmarchy` from any working directory if `~/.local/bin` is on
your PATH, or invoke the launcher by its full path. Bootstrap leaves
the launcher unchanged in other checkouts; run
`bash scripts/install-launcher.sh` explicitly to use a custom checkout.
The launcher installer refuses to replace a different existing launcher.
Reuse a prepared image rather than rebuild it merely to install the
Skill or create another instance.

The bundled [Fauxmarchy Skill](skills/fauxmarchy/SKILL.md) teaches the
host-side agent to operate the installed product. The installer copies
the complete Skill to `~/.agents/skills/fauxmarchy` for Codex. For another
harness that supports Agent Skills, supply its documented user-level
Skills directory to `bash scripts/install-skill.sh DIRECTORY`.
Run the installer as the user who runs the host agent, without sudo.
Use a new agent session to verify discovery. The Skill belongs to the
host; it does not authenticate the separate agent inside a guest.

The installer is safe to repeat with an identical Skill. If an existing
copy differs, it refuses to overwrite it: review and preserve that copy
outside the active Skills directory before installing the revised version.
Reinstall the reviewed Skill after updating Fauxmarchy when its contents
change.

For Codex, a fresh guest has its own login. Open the instance, use
**Config > Log in to Codex**, and complete authentication before assigning
work to the guest agent. The host agent can verify the guest login with
`fauxmarchy ssh dev 'codex login status'`.

## Documentation

- [Using Fauxmarchy](docs/using-fauxmarchy.md) — practical development workflows.
- [CLI reference](docs/cli-reference.md) and [CLI transition](docs/cli-transition.md)
  — commands, compatibility, and implementation boundaries.
- [Agent onboarding](docs/agent-onboarding.md) and [API](docs/API.md)
  — agent and programmatic interfaces.
- [Development](DEVELOPMENT.md) and [portable state design](docs/design/state.md)
  — installation, architecture, and environment management.
- [Omarchy desktop plugin](https://github.com/benJephunneh/fauxmarchy-plugin)
  — optional management interface.

## Attribution and license

Fauxmarchy derives from Open Computer by Mintplex Labs and its contributors.
It is licensed under [AGPL-3.0](LICENSE); upstream copyright notices and
corresponding-source obligations remain in force. See the
[identity and compatibility notes](docs/identity.md).
