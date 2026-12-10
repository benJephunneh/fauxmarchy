#!/usr/bin/env bash
# Stage an independent development package, never a live password service.
set -euo pipefail
umask 077
if [[ $# -ne 2 || "$1" != --prefix || -z "$2" ]]; then
    echo 'usage: bash install.sh --prefix NEW_DIRECTORY' >&2
    exit 64
fi
src="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
dest="$2"
if [[ -e "$dest" || -L "$dest" ]]; then
    echo 'Refusing to overwrite an existing installation.' >&2
    exit 73
fi
mkdir -m 700 -- "$dest"
# The allowlist excludes local config, keys, password stores, and logs.
cp -R -- "$src/package.json" "$src/broker.js" "$src/digest.js" \
    "$src/sealed.js" "$src/transport" "$src/fx-vault.js" \
    "$src/phone" "$src/reference" "$src/test" \
    "$src/README.md" "$src/SECURITY.md" "$src/NOTICE.md" "$src/LICENSE" "$dest/"
printf 'Staged a development package at %s. No service has been started.\n' "$dest"
