#!/usr/bin/env bash
# Install a committed Fauxmarchy revision independently of its Git checkout.
set -euo pipefail

if (( $# != 0 )); then
  printf 'Usage: %s\n' "$0" >&2
  exit 2
fi
source_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
parent="$HOME/.local/share"
target="$parent/fauxmarchy"
launcher="$HOME/.local/bin/fauxmarchy"

fail() { printf '%s\n' "$*" >&2; exit 1; }

repo_root="$(git -C "$source_root" rev-parse --show-toplevel 2>/dev/null)" || fail 'Run this installer from the Fauxmarchy source repository.'
[[ "$repo_root" -ef "$source_root" ]] || fail 'Run this installer from the Fauxmarchy source repository.'
revision="$(git -C "$source_root" rev-parse --verify HEAD)"

# This is a fresh install, not a migration or an in-place upgrade.
if [[ -e "$target" || -L "$target" ]]; then
  fail "An installation already exists at $target. Preserve it; see DEVELOPMENT.md before migrating or updating."
fi
if [[ -e "$launcher" || -L "$launcher" ]] || command -v fauxmarchy >/dev/null 2>&1; then
  fail 'An existing Fauxmarchy launcher was found. Resolve the current installation before installing another.'
fi
for dir in agents master/base_image master/unpacked; do
  if [[ -d "$source_root/$dir" ]] && [[ -n "$(find "$source_root/$dir" -mindepth 1 -maxdepth 1 -print -quit)" ]]; then
    fail "The source checkout contains runtime state at $dir. Preserve and migrate the existing installation separately."
  fi
done

# Export only committed files. No .git, untracked state, private keys, images,
# node_modules, or build artifacts from the source checkout are copied.
umask 077
mkdir -p -- "$parent"
stage="$(mktemp -d "$parent/.fauxmarchy-install.XXXXXXXX")"
trap 'if [[ -n "$stage" ]]; then rm -rf -- "$stage"; fi' EXIT
printf 'Installing Fauxmarchy revision %s into %s\n' "$revision" "$target"
git -C "$source_root" archive --format=tar "$revision" | tar -xf - -C "$stage"
[[ -f "$stage/scripts/bootstrap.sh" && -f "$stage/scripts/install-launcher.sh" ]] || fail 'The selected revision lacks installation components.'
bash "$stage/scripts/bootstrap.sh"
[[ -x "$stage/fauxmarchy" ]] || fail 'CLI build did not produce a launcher.'
"$stage/fauxmarchy" --version

# Publish the complete built tree only if the destination remains unused.
mv -T --no-clobber -- "$stage" "$target"
[[ ! -e "$stage" ]] || fail "The installation destination appeared during setup: $target"
stage=""
bash "$target/scripts/install-launcher.sh"
"$launcher" --version
printf '\nFauxmarchy installed at %s\n' "$target"
printf 'Next, install the host Skill and prepare the first image:\n'
printf '  bash %q\n' "$target/scripts/install-skill.sh"
printf '  %q image build\n' "$launcher"
printf '  %q create dev -o\n' "$launcher"
