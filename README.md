# Fauxmarchy

Fauxmarchy gives each AI agent its own Omarchy desktop: an isolated Linux/KVM
guest with a real Wayland GUI, a browser, a terminal, host-controlled services,
and a persistent home volume. A human can watch and use the same desktop through
a browser while the agent works inside it.

Fauxmarchy is an independent project founded on the Omarchy Linux distribution.
It began as a derivative of [Mintplex-Labs/open-computer](https://github.com/Mintplex-Labs/open-computer),
whose architecture and source remain credited below. The guest, provisioning,
CLI, services, and documentation here describe Fauxmarchy's Omarchy-based
runtime, not the upstream Debian/XFCE product.

## What it provides

- **One isolated guest per agent.** QEMU overlays share a pinned Omarchy base
  image while each agent keeps its own home volume, SSH key, harness, and state.
- **A visible desktop.** Hyprland and Wayland run through virgl; wayvnc and
  noVNC expose the desktop at a local browser URL. virgl is required for the
  normal graphical path.
- **Agent-facing services.** The interface service provides desktop, browser,
  native-app, vault, and deliverable tools. The memory manager provides the
  agent's inspectable memory UI.
- **Multiple harnesses.** The guest can run Pi, Codex, Hermes, or Omarchy's
  native agent launcher, selected per agent without rebuilding the image.
- **Portable state and recipes.** Private state archives remain separate from
  opt-in shareable recipes. Directory recipes can reconstruct software,
  configuration, skills, integrations, artifacts, and functional verification.
- **A host CLI and optional Omarchy plugin.** The `open-computer` CLI manages
  guests; the optional [fauxmarchy-plugin](https://github.com/benJephunneh/fauxmarchy-plugin)
  presents the same agents in the Omarchy bar.

## Requirements

Fauxmarchy currently supports one platform:

- Linux with `/dev/kvm` and `/dev/dri/renderD128`
- QEMU/KVM, curl, OpenSSH, socat, and ImageMagick
- Node.js and npm for building the CLI and service bundles

There are no macOS, Windows, aarch64, or EFI paths. The base image is an
Omarchy product and is pinned in [`master/image.json`](master/image.json). It is
not stored in Git; the first image fetch downloads and verifies the published
image and its unpacked kernel files.

## Install and start

Clone the primary branch and build the host CLI:

```bash
git clone https://github.com/benJephunneh/fauxmarchy.git
cd fauxmarchy
bash scripts/bootstrap.sh
```

For a new host, build the pinned guest image. This is a production operation and
requires every existing agent to be stopped:

```bash
./open-computer build
```

Then create an agent and open its desktop:

```bash
./open-computer start myagent
open http://localhost:9800
```

The default new-agent harness is Codex. To start without opening a Chromium app
window, use `./open-computer start myagent --no-window`. An existing checkout
may also expose the same CLI through the optional `fauxmarchy` wrapper, normally
at `~/.local/bin/fauxmarchy`; the companion plugin uses that wrapper by default.

## Daily operation

```bash
./open-computer list
./open-computer status myagent
./open-computer open myagent
./open-computer ssh myagent 'sudo -n id -un'
./open-computer harness myagent              # inspect the selected harness
./open-computer harness myagent hermes      # change it for later turns
./open-computer up myagent
./open-computer down myagent
```

Use `--json` for scripts and integrations. The CLI also supports agent rename,
home-volume growth, usage inspection, service restart, VNC endpoint discovery,
and graceful versus forceful shutdown. `destroy` deletes an agent's disks and
should be treated as destructive.

The desktop stream is forwarded to `localhost:<app-port>` (normally `9800` for
the first agent), SSH to port `2222`, and additional guest services can be
forwarded with `OPEN_COMPUTER_FORWARDS=host:guest,...` before the guest starts.

## Portable state and recipes

Fauxmarchy records agent intent in the guest's `~/.fauxmarchy/` state
infrastructure. The journal, baseline inventory, and content-addressed blobs
support private recovery and drift inspection:

```bash
./open-computer state export myagent > myagent.state.tar.zst
./open-computer state check myagent
./open-computer state import fresh-agent < myagent.state.tar.zst
```

Private archives are not shareable recipes. Recipe exports are explicit and
exclude credentials, the private journal, unselected discoveries, and wholesale
home-volume contents. A directory recipe is the operational form:

```bash
./open-computer recipe init myagent ./recipes/myagent
./open-computer recipe export myagent ./recipes/myagent
./open-computer verify ./recipes/myagent
./open-computer install ./recipes/myagent fresh-agent
./open-computer verify ./recipes/myagent fresh-agent
```

`install` creates or updates the appropriate agent and performs functional
verification inside the guest. Repeated installation preserves personal state.
Use `recipe diff` to compare an installed agent with a recipe, and use the
legacy `recipe install`, `recipe update`, `recipe export`, and `recipe verify`
commands with `.tar.zst` files when an archive is specifically required.

## Development

Read [`DEVELOPMENT.md`](DEVELOPMENT.md) before changing behavior. It records the
guest layout, provisioning boundaries, harness contracts, state design, browser
integration, and validation expectations.

Common host-side checks are:

```bash
cd cli
npm run typecheck
npm test
npm run build

cd ../
bash -n scripts/window.sh
bash -n services/build.sh
bash scripts/test.sh
bash services/build.sh
```

`./open-computer build` is the golden-image build and is intentionally separate
from these host-side checks. Never commit agent disks, images, keys, credentials,
or `.env` files.

## Attribution and license

Fauxmarchy preserves the upstream [Mintplex-Labs/open-computer](https://github.com/Mintplex-Labs/open-computer)
architecture and attribution while targeting Omarchy. Omarchy is the guest OS;
references to Omarchy in provisioning, paths, harnesses, and the desktop theme
are genuine runtime references.

Open Computer was created by Mintplex Labs. Its upstream attribution and
corresponding-source obligations remain acknowledged here and in the source
history.

This project is licensed under [AGPL-3.0](LICENSE), inherited from upstream.
Copyright notices and corresponding-source obligations remain in force.
