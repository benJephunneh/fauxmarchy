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

```bash
git clone https://github.com/benJephunneh/fauxmarchy.git
cd fauxmarchy
bash scripts/bootstrap.sh
./fauxmarchy image build
./fauxmarchy create dev -o
```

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
