#!/bin/bash
# Build the CLI in this tree. Installation and launcher registration are separate.
# The installer calls this script in a staged, independent distribution tree.
# Developers may also run it in a source checkout without changing the host launcher.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$root"

say() { printf '%s\n' "$*"; }

say "=== Checking host prerequisites ==="
missing=()
for bin in qemu-system-x86_64 qemu-img curl ssh scp node npm; do
  command -v "$bin" >/dev/null 2>&1 || missing+=("$bin")
done
if (( ${#missing[@]} )); then
  say "Missing: ${missing[*]}"
  say "On Arch:  sudo pacman -S qemu-desktop libisoburn curl openssh nodejs npm"
  say "On Debian: sudo apt install qemu-system-x86 qemu-utils curl openssh-client nodejs npm"
  exit 1
fi
if [[ ! -e /dev/dri/renderD128 ]]; then
  say "WARNING: no /dev/dri/renderD128. Guests need virgl; without a render node"
  say "         the desktop boots to a black screen. Refusing to build."
  exit 1
fi
say "  qemu, curl, ssh, Node.js, npm, render node: ok"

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

say "CLI built in $root. The host launcher is unchanged."
