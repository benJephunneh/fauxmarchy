#!/bin/bash
# Everything that can be checked without booting a guest.
set -uo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$root"
fail=0

run() {
  local name="$1"; shift
  printf '\n=== %s ===\n' "$name"
  if "$@"; then :; else
    printf 'FAILED: %s\n' "$name"
    fail=1
  fi
}

run "CLI unit tests" bash -c 'cd cli && npm test'
run "service tests" bash -c '
  set -u
  cd services
  status=0
  for test_file in test/*.test.js; do
    if node --test --test-reporter=spec "$test_file"; then
      :
    else
      status=1
    fi
  done
  exit "$status"
'
run "host bootstrap syntax" bash -n scripts/bootstrap.sh
run "host launcher installation" bash scripts/test-install-launcher.sh
run "independent installation" bash scripts/test-install.sh
run "provision.sh syntax" bash -n master/setup/provision.sh
run "guest script syntax" bash -c 'for f in master/setup/guest/*; do bash -n "$f" || exit 1; done'
run "pi symlink regression" bash master/setup/tests/pi-symlink.sh
run "codex effort regression" bash master/setup/tests/codex-effort.sh

printf '\n'
if (( fail )); then echo "Some checks failed."; exit 1; fi
echo "All checks passed."
