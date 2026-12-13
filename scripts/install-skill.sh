#!/usr/bin/env bash
# Install the repository's agent usage Skill on the host, not in a guest.
set -euo pipefail

if (( $# > 1 )); then
  printf 'Usage: %s [skills-directory]\n' "$0" >&2
  exit 2
fi
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
source_dir="$root/skills/fauxmarchy"
skills_dir="${1:-$HOME/.agents/skills}"
target="${skills_dir%/}/fauxmarchy"

if [[ -L "$target" || -e "$target" ]]; then
  if [[ ! -L "$target" && -d "$target" ]] && diff -qr -- "$source_dir" "$target" >/dev/null; then
    printf 'Fauxmarchy Skill already installed: %s\n' "$target"
    exit 0
  fi
  printf 'A different Skill already exists at %s. Review and preserve it before replacing it.\n' "$target" >&2
  exit 1
fi
mkdir -p -- "$skills_dir"
mkdir -- "$target"
cp -R -- "$source_dir/." "$target/"
printf 'Installed Fauxmarchy Skill: %s\n' "$target"
