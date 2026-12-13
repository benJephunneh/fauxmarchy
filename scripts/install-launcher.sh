#!/usr/bin/env bash
# Install the host-side command for this built checkout without replacing another.
set -euo pipefail

if (( $# != 0 )); then
  printf 'Usage: %s\n' "$0" >&2
  exit 2
fi
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
source="$root/fauxmarchy"
target="$HOME/.local/bin/fauxmarchy"

if [[ ! -f "$source" || ! -x "$source" ]]; then
  printf 'Build Fauxmarchy first: %s\n' "$source" >&2
  exit 1
fi
if [[ -e "$target" || -L "$target" ]]; then
  if [[ ! -L "$target" || ! "$target" -ef "$source" ]]; then
    printf 'A different launcher exists at %s. Review it before changing installations.\n' "$target" >&2
    exit 1
  fi
  printf 'Fauxmarchy launcher already installed: %s\n' "$target"
else
  mkdir -p -- "$HOME/.local/bin"
  ln -sT -- "$source" "$target"
  printf 'Installed Fauxmarchy launcher: %s\n' "$target"
fi

resolved="$(command -v fauxmarchy || true)"
if [[ -z "$resolved" || ! "$resolved" -ef "$source" ]]; then
  printf 'Use %s or ensure %s/.local/bin is on PATH before other Fauxmarchy launchers.\n' "$target" "$HOME"
fi
