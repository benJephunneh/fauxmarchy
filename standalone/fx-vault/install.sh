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
# Copy files, not directory trees: local additions cannot hitch a ride.
for file in AGENTS.md LICENSE NOTICE.md README.md SECURITY.md package.json \
    broker.js digest.js sealed.js fx-vault.js install.sh \
    transport/ntfy.js phone/fx-approve \
    reference/ntfy-server.yml reference/fx-vault-dev.service \
    test/standalone.test.js test/vault.test.js test/vault-digest.test.js test/vault-sealed.test.js; do
    if [[ ! -f "$src/$file" || -L "$src/$file" ]]; then
        echo "Missing or symbolic-link package file: $file" >&2
        exit 66
    fi
    mkdir -p -- "$dest/$(dirname -- "$file")"
    cp --preserve=mode -- "$src/$file" "$dest/$file"
done
printf 'Staged a development package at %s. No service has been started.\n' "$dest"
