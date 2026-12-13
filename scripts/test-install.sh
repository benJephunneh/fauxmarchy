#!/usr/bin/env bash
# Test the real installer and launcher using a disposable committed fixture.
# The fixture substitutes the build, not the export, installation or launcher.
set -euo pipefail
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
tmp="$(mktemp -d)"
trap 'rm -rf -- "$tmp"' EXIT
export HOME="$tmp/home"
export PATH="$HOME/.local/bin:/usr/bin:/bin"
repo="$tmp/separate disk/source checkout"
target="$HOME/.local/share/fauxmarchy"
launcher="$HOME/.local/bin/fauxmarchy"
mkdir -p "$repo/scripts" "$repo/cli" "$repo/services" "$repo/master" "$repo/skills/fauxmarchy"
cp "$root/scripts/install.sh" "$root/scripts/install-launcher.sh" "$repo/scripts/"
ln -s cli/dist/fauxmarchy "$repo/fauxmarchy"
printf 'image manifest fixture\n' > "$repo/master/image.json"
printf 'service fixture\n' > "$repo/services/build.sh"
printf 'skill fixture\n' > "$repo/skills/fauxmarchy/SKILL.md"
cat > "$repo/scripts/bootstrap.sh" <<'BUILD'
#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
[[ "${FAIL_BUILD:-}" != 1 ]] || exit 42
mkdir -p cli/dist
cat > cli/dist/fauxmarchy <<'LAUNCH'
#!/bin/sh
self=$(readlink -f "$0")
root=$(dirname "$(dirname "$(dirname "$self")")")
case "$1" in
  --version) printf 'fixture 1.0\n' ;;
  root) printf '%s\n' "$root" ;;
  *) exit 2 ;;
esac
LAUNCH
chmod +x cli/dist/fauxmarchy
BUILD
git -C "$repo" init -q
git -C "$repo" add .
git -C "$repo" -c user.name=Fixture -c user.email=fixture@example.invalid commit -qm fixture
printf 'private untracked file\n' > "$repo/private.txt"
printf 'uncommitted edit\n' > "$repo/services/build.sh"

# Do not publish a partial build.
if FAIL_BUILD=1 bash "$repo/scripts/install.sh"; then exit 1; fi
[[ ! -e "$target" && ! -L "$launcher" ]]
[[ -z "$(find "$HOME/.local/share" -maxdepth 1 -name '.fauxmarchy-install.*' -print -quit)" ]]

# Existing runtime state and unrelated launchers must be preserved.
mkdir -p "$repo/agents/existing"
printf 'preserve\n' > "$repo/agents/existing/home.qcow2"
if bash "$repo/scripts/install.sh"; then exit 1; fi
[[ "$(cat "$repo/agents/existing/home.qcow2")" == preserve ]]
rm -rf -- "$repo/agents"
mkdir -p "$HOME/.local/bin"
ln -s "$tmp/missing" "$launcher"
if bash "$repo/scripts/install.sh"; then exit 1; fi
[[ "$(readlink "$launcher")" == "$tmp/missing" ]]
rm -- "$launcher"

# The installation root, not the source root, must own the installed program.
bash "$repo/scripts/install.sh"
[[ -L "$launcher" && "$launcher" -ef "$target/fauxmarchy" ]]
[[ ! -e "$target/.git" && ! -e "$target/private.txt" && ! -e "$target/agents" ]]
[[ "$(cat "$target/services/build.sh")" == 'service fixture' ]]
[[ -f "$target/master/image.json" && -f "$target/skills/fauxmarchy/SKILL.md" ]]
[[ "$(cd "$tmp" && fauxmarchy root)" == "$target" ]]
mkdir -p "$target/agents/existing"
printf 'preserve installed state\n' > "$target/agents/existing/home.qcow2"
if bash "$repo/scripts/install.sh"; then exit 1; fi
[[ "$(cat "$target/agents/existing/home.qcow2")" == 'preserve installed state' ]]

# A missing source checkout must not affect the installed launcher or payload.
mv -- "$repo" "$repo.removed"
[[ "$(cd "$tmp" && fauxmarchy --version)" == 'fixture 1.0' ]]
[[ "$(cd "$tmp" && fauxmarchy root)" == "$target" ]]
[[ -f "$target/services/build.sh" ]]
printf 'Independent installation checks passed.\n'
