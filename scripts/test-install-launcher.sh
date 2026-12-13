#!/usr/bin/env bash
# Exercise launcher installation without touching the real home or booting a guest.
set -euo pipefail
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
tmp="$(mktemp -d)"
trap 'rm -rf -- "$tmp"' EXIT
export HOME="$tmp/home"
export PATH="$HOME/.local/bin:$PATH"
checkout="$HOME/.local/share/fauxmarchy"
target="$HOME/.local/bin/fauxmarchy"
mkdir -p "$checkout/scripts" "$checkout/cli/dist"
cp "$root/scripts/install-launcher.sh" "$checkout/scripts/"
installer="$checkout/scripts/install-launcher.sh"
ln -s cli/dist/fauxmarchy "$checkout/fauxmarchy"

# An unbuilt checkout may not publish a dangling launcher.
if bash "$installer"; then exit 1; fi
[[ ! -e "$target" && ! -L "$target" ]]
printf '#!/bin/sh\nprintf "fixture %%s\\n" "$1"\n' > "$checkout/cli/dist/fauxmarchy"
chmod +x "$checkout/cli/dist/fauxmarchy"

# Fresh install, invocation outside the checkout, and identical reinstall.
bash "$installer"
[[ -L "$target" && "$target" -ef "$checkout/fauxmarchy" ]]
[[ "$(cd "$tmp" && fauxmarchy --help)" == 'fixture --help' ]]
bash "$installer"
[[ -L "$target" && "$target" -ef "$checkout/fauxmarchy" ]]

# Refuse a different checkout, a dangling link, and a regular file.
other="$tmp/other checkout"
mkdir -p "$other/scripts"
cp "$installer" "$other/scripts/"
cp "$checkout/cli/dist/fauxmarchy" "$other/fauxmarchy"
if bash "$other/scripts/install-launcher.sh"; then exit 1; fi
[[ "$target" -ef "$checkout/fauxmarchy" ]]
rm -- "$target"
ln -s "$tmp/missing" "$target"
if bash "$installer"; then exit 1; fi
[[ "$(readlink "$target")" == "$tmp/missing" ]]
rm -- "$target"
printf 'local wrapper\n' > "$target"
if bash "$installer"; then exit 1; fi
[[ "$(cat "$target")" == 'local wrapper' ]]
printf 'Launcher installation checks passed.\n'
