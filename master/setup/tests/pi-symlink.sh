#!/usr/bin/env bash
# Regression test for the pi symlink bug: the second run of provisioning made
# /usr/local/bin/pi point at itself, and every harness launch then died with
# `spawn ELOOP` while `pi --version` still looked fine.
#
# This does not re-implement the fix. It extracts the real block out of
# provision.sh and runs it against fixtures, so it fails when the shipping code
# regresses rather than when a copy of it does.
set -u

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
provision="$here/../provision.sh"
[ -f "$provision" ] || { echo "FAIL: cannot find provision.sh"; exit 1; }

block="$(sed -n '/^PI_BIN="\$(su - /,/^\[ -x "\$PI_BIN" \] || PI_BIN=\/usr\/bin\/pi$/p' "$provision")"
[ -n "$block" ] || { echo "FAIL: PI_BIN block not found in provision.sh (did it move?)"; exit 1; }

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
mkdir -p "$work/usr/local/bin" "$work/usr/bin" "$work/real"
printf '#!/bin/sh\necho 1.5.2\n' >"$work/real/cli.js"
chmod +x "$work/real/cli.js"
ln -s "$work/real/cli.js" "$work/usr/bin/pi"

# The block hardcodes /usr/local/bin and /usr/bin. Rehome them under $work.
patched="$(printf '%s\n' "$block" | sed "s#/usr/local/bin#$work/usr/local/bin#g; s#/usr/bin#$work/usr/bin#g")"

USER_NAME=omarchy
log() { :; }
STUB_PI=""
su() { printf '%s\n' "$STUB_PI"; }   # stands in for `su - omarchy -c 'command -v pi'`

resolve() { # $1 = what `command -v pi` would return on this pass
  STUB_PI="$1"
  PI_BIN=""
  eval "$patched"
  printf '%s' "$PI_BIN"
}

fail=0

# Case 1: first run — the npm-installed link is the real thing.
out1="$(resolve "$work/usr/bin/pi")"
[ "$out1" = "$work/real/cli.js" ] || { echo "FAIL first run: got '$out1'"; fail=1; }

# Case 2: second run — command -v now resolves through the link we wrote.
ln -sfn "$out1" "$work/usr/local/bin/pi"
out2="$(resolve "$work/usr/local/bin/pi")"
[ "$out2" = "$work/real/cli.js" ] || { echo "FAIL rerun: got '$out2'"; fail=1; }

# Case 3: the broken state itself — /usr/local/bin/pi points at itself.
ln -sfn "$work/usr/local/bin/pi" "$work/usr/local/bin/pi"
out3="$(resolve "$work/usr/local/bin/pi")"
[ "$out3" = "$work/usr/bin/pi" ] || { echo "FAIL self-link: got '$out3'"; fail=1; }

# The fix must leave a usable link, never one that loops.
ln -sfn "$out2" "$work/usr/local/bin/pi"
[ -x "$work/usr/local/bin/pi" ] || { echo "FAIL: installed link is not executable"; fail=1; }
resolved="$(readlink -f "$work/usr/local/bin/pi")"
[ "$resolved" = "$work/real/cli.js" ] || { echo "FAIL: installed link resolves to '$resolved'"; fail=1; }

[ "$fail" = 0 ] && echo "PASS: pi resolves to the real binary on first run, rerun, and self-link"
exit "$fail"
