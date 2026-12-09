# Working in this repository

Fauxmarchy is an independent Linux/KVM project founded on the Omarchy operating
system. It began as a derivative of Mintplex-Labs/open-computer and boots an
Omarchy guest as an agent's own machine. The product is the guest image and the CLI that manages it;
`DEVELOPMENT.md` is the design record and the place to look before changing
behaviour. Read it before your first edit — the reasoning behind most of this tree
is in there, including decisions that look arbitrary until you read them.

For host-side operation, guest harness selection, session management, browser
MCP tools and credential boundaries, read [Agent onboarding](docs/agent-onboarding.md)
before operating a guest or proposing a new agent interface.

## Invariants

- **One platform.** Linux host, `/dev/kvm`, a DRM render node. No macOS, Windows,
  aarch64 or EFI paths; do not add them back.
- **virgl is mandatory for the desktop.** `--graphics gl` is the default and
  refuses to start without a render node, because plain `virtio-vga` scans out
  black. `vnc` is the escape hatch, not the normal path.
- **The base image is a product, not scratch space.** `master/base_image/*.qcow2`
  is gitignored and must never be committed. `master/image.json` pins the guest
  version, URL and sha256; changing the guest means editing that file on purpose.
- **Never edit `/usr/share/omarchy/`.** That is the packaged system tree. User
  customization lives in `~/.config/omarchy/`, and provisioning edits belong in
  `master/setup/`.
- **Provisioning installs into the image, never into `/home`.** Each agent gets a
  fresh home volume, so anything written under `/home` at bake time is invisible
  afterwards. Use `--prefix /usr` for global npm installs.
- **Secrets never enter the tree.** Keys, tokens and DSNs live in the user's own
  stores; `master/base_image/id_ed25519`, `.env` and `agents/` are gitignored.

## Testing

- `cd cli && npm run typecheck && npm test` before any commit that touches the
  CLI. The suite is fast and covers qemu argument construction, the home-volume
  split, port forwarding and the agent registry.
- `master/setup/provision.sh` has no unit tests. Check a change against a real
  provisioned guest with the dry-run form (`pacman -Rs --print …`) and, for
  removals, prove the survivor check is silent — a removal block that fails
  quietly is a failure mode this repository has already hit.
- `bash -n` any shell you touch.

## Provisioning and images

The image is baked by `./fauxmarchy image build`, which requires **every agent
stopped** (their disks are overlays on the base). After a bake, existing agents
refuse to boot against the new base (`base_id` guard) and are rebuilt with
`destroy --keep-home` plus `create --home-ref` against the kept volume — the first
moves the volume, the second attaches it in place, so neither copies 16 GB.

Keep the package-removal list short and justified, log why something was skipped,
and remember the change ships inside an image nobody rebuilds immediately.

## Commits

Small, single-purpose commits whose message says what was wrong, what changed and
how it was verified — the history is read as design notes. Do not amend or rewrite
pushed commits. Never commit agent disks, images, `.env` files or anything under
`agents/`.
