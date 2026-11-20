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

# 1. No config at all — the case that broke: the file must be created, with the
#    expensive defaults off (medium effort, standard service tier).
bash "$SCRIPT" "$TMP/a" medium >/dev/null
if [ -f "$TMP/a/.codex/config.toml" ] \
   && grep -qx 'model_reasoning_effort = "medium"' "$TMP/a/.codex/config.toml" \
   && grep -qx 'service_tier = "standard"' "$TMP/a/.codex/config.toml"; then
  pass "missing config is created with medium effort and the standard tier"
else
  bad "missing config was not created correctly (got: $(cat "$TMP/a/.codex/config.toml" 2>/dev/null))"
fi

# 2. An existing xhigh value is replaced.
mkdir -p "$TMP/b/.codex"
printf 'model = "gpt-6-luna"\nmodel_reasoning_effort = "xhigh"\n' > "$TMP/b/.codex/config.toml"
bash "$SCRIPT" "$TMP/b" medium >/dev/null
if grep -qx 'model_reasoning_effort = "medium"' "$TMP/b/.codex/config.toml"; then
  pass "existing xhigh becomes medium"
else
  bad "existing xhigh was left alone (got: $(grep effort "$TMP/b/.codex/config.toml"))"
fi

# 2b. A file that already says fast is brought back to standard.
mkdir -p "$TMP/d/.codex"
printf 'service_tier = "fast"\n' > "$TMP/d/.codex/config.toml"
bash "$SCRIPT" "$TMP/d" medium >/dev/null
if grep -qx 'service_tier = "standard"' "$TMP/d/.codex/config.toml"; then
  pass "existing fast tier becomes standard"
else
  bad "fast tier survived provisioning"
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
bash "$SCRIPT" "$TMP/c" medium >/dev/null
tbl="$(grep -n '^\[' "$TMP/c/.codex/config.toml" | head -1 | cut -d: -f1)"
eff="$(grep -n '^model_reasoning_effort' "$TMP/c/.codex/config.toml" | cut -d: -f1)"
tier="$(grep -n '^service_tier' "$TMP/c/.codex/config.toml" | cut -d: -f1)"
if [ -n "$tbl" ] && [ -n "$eff" ] && [ -n "$tier" ] && [ "$eff" -lt "$tbl" ] && [ "$tier" -lt "$tbl" ]; then
  pass "both keys are inserted above existing tables"
else
  bad "keys landed inside a table (table:$tbl effort:$eff tier:$tier)"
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
