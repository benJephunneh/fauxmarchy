#!/bin/bash
# Set up a fresh clone and build the CLI. Install the user-level launcher from
# the conventional installation directory; leave development checkouts alone.
#
# `./fauxmarchy` is a tracked symlink into cli/dist, and cli/dist is build
# output, so in a new clone the command is a dangling link. This builds it and
# checks the host has what a guest needs. Safe to re-run.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$root"

say() { printf '%s\n' "$*"; }

say "=== Checking host prerequisites ==="
missing=()
for bin in qemu-system-x86_64 qemu-img curl ssh scp; do
  command -v "$bin" >/dev/null 2>&1 || missing+=("$bin")
done
if (( ${#missing[@]} )); then
  say "Missing: ${missing[*]}"
  say "On Arch:  sudo pacman -S qemu-desktop libisoburn curl openssh"
  say "On Debian: sudo apt install qemu-system-x86 qemu-utils curl openssh-client"
  exit 1
fi
if [[ ! -e /dev/dri/renderD128 ]]; then
  say "WARNING: no /dev/dri/renderD128. Guests need virgl; without a render node"
  say "         the desktop boots to a black screen. Refusing to build."
  exit 1
fi
say "  qemu, curl, ssh, render node: ok"

say ""
say "=== Installing CLI dependencies ==="
if [[ -f cli/package-lock.json ]]; then
  (cd cli && npm ci --silent)
else
  (cd cli && npm install --silent)
fi

say ""
say "=== Building the CLI ==="
(cd cli && npm run build --silent)
chmod +x cli/dist/open-computer
chmod +x cli/dist/fauxmarchy

if [[ "$root" -ef "$HOME/.local/share/fauxmarchy" ]]; then
  say ""
  say "=== Installing the host launcher ==="
  bash scripts/install-launcher.sh
else
  say ""
  say "Nonstandard checkout; the existing host launcher is unchanged."
  say "To use this checkout as your installation, run bash scripts/install-launcher.sh."
fi

say ""
say "Ready. Next:"
say "  bash scripts/install-skill.sh  # install the host-side Skill"
say "  ./fauxmarchy image build  # fetch and provision the image for a fresh installation only"
say "  ./fauxmarchy create myagent -o"
say "  ./fauxmarchy --help"
