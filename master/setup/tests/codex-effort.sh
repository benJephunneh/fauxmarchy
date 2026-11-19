#!/bin/bash
# Regression: provisioning used to wait for ~/.codex/config.toml to exist before
# setting reasoning effort, but a fresh image has no such file — so the default
# silently never applied and every new agent paid xhigh's 30-60 s first token.
set -u

HERE="$(cd "$(dirname "$0")/.." && pwd)"
SCRIPT="$HERE/guest/codex-defaults"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
fail=0

pass() { printf '  ok   %s\n' "$1"; }
bad() { printf '  FAIL %s\n' "$1"; fail=1; }

# 1. No config at all — the case that broke: the file must be created.
out="$(bash "$SCRIPT" "$TMP/a" medium)"
if [ -f "$TMP/a/.codex/config.toml" ] && [ "$out" = 'model_reasoning_effort = "medium"' ]; then
  pass "missing config is created with medium"
else
  bad "missing config was not created (got: $out)"
fi

# 2. An existing xhigh value is replaced.
mkdir -p "$TMP/b/.codex"
printf 'model = "gpt-6-luna"\nmodel_reasoning_effort = "xhigh"\n' > "$TMP/b/.codex/config.toml"
out="$(bash "$SCRIPT" "$TMP/b" medium)"
if [ "$out" = 'model_reasoning_effort = "medium"' ]; then
  pass "existing xhigh becomes medium"
else
  bad "existing xhigh was left alone (got: $out)"
fi
if grep -q '^model = "gpt-6-luna"' "$TMP/b/.codex/config.toml"; then
  pass "neighbouring keys survive the edit"
else
  bad "the edit damaged neighbouring keys"
fi

# 3. A config with tables but no effort key must get the key above the tables,
#    otherwise the line lands inside the last section and Codex ignores it.
mkdir -p "$TMP/c/.codex"
printf '[mcp_servers.open-computer]\ncommand = "node"\n' > "$TMP/c/.codex/config.toml"
out="$(bash "$SCRIPT" "$TMP/c" medium)"
first="$(head -1 "$TMP/c/.codex/config.toml")"
if [ "$first" = 'model_reasoning_effort = "medium"' ] && [ "$out" = "$first" ]; then
  pass "key is inserted above existing tables"
else
  bad "key was inserted in the wrong place (first line: $first)"
fi

# 4. Idempotent: a second run changes nothing.
before="$(md5sum "$TMP/b/.codex/config.toml" | cut -d' ' -f1)"
bash "$SCRIPT" "$TMP/b" medium >/dev/null
after="$(md5sum "$TMP/b/.codex/config.toml" | cut -d' ' -f1)"
if [ "$before" = "$after" ]; then
  pass "second run is a no-op"
else
  bad "second run rewrote the file"
fi

if [ "$fail" -ne 0 ]; then
  echo "codex-effort: FAILED"
  exit 1
fi
echo "codex-effort: all checks passed"
