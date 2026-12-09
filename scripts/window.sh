#!/bin/bash
# Open Fauxmarchy as its own window rather than a browser tab.
#
#   scripts/window.sh            # the only agent, if there is one
#   scripts/window.sh myagent    # a named agent
#   scripts/window.sh --install  # add a launcher entry, then exit
#
# Chromium's app mode gives a window with no tabs, no address bar and its own
# WM_CLASS, so Hyprland rules and a keybind treat it like any other application.
# It uses a private profile: the window keeps its own state and cannot see, or be
# seen by, your everyday browser session.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
AGENTS_DIR="${FAUXMARCHY_AGENTS_DIR-${OPEN_COMPUTER_AGENTS_DIR-$ROOT/agents}}"
DATA_DIR="${XDG_DATA_HOME:-$HOME/.local/share}/fauxmarchy"
BROWSER="${FAUXMARCHY_BROWSER:-chromium}"
SIZE="${FAUXMARCHY_SIZE:-1400,900}"

install_desktop() {
  local dir="${XDG_DATA_HOME:-$HOME/.local/share}/applications"
  mkdir -p "$dir"
  cat > "$dir/fauxmarchy.desktop" <<EOF
[Desktop Entry]
Type=Application
Name=Fauxmarchy
Comment=An Omarchy desktop for an AI agent
Exec=$ROOT/scripts/window.sh
Terminal=false
Categories=Development;
StartupWMClass=chrome-localhost__-Default
EOF
  echo "Installed $dir/fauxmarchy.desktop"
  echo "Hyprland keybind: o.bind(\"SUPER + ALT + F\", \"Fauxmarchy\", \"fauxmarchy\")"
}

if [ "${1:-}" = "--install" ]; then
  install_desktop
  exit 0
fi

if ! command -v "$BROWSER" >/dev/null 2>&1; then
  echo "No $BROWSER on PATH. Set FAUXMARCHY_BROWSER, or run a browser yourself." >&2
  exit 1
fi

AGENT="${1:-}"
if [ -z "$AGENT" ]; then
  mapfile -t found < <(ls -1 "$AGENTS_DIR" 2>/dev/null)
  if [ "${#found[@]}" -ne 1 ]; then
    echo "Choose an agent: scripts/window.sh <name>  (found: ${found[*]:-none})" >&2
    exit 1
  fi
  AGENT="${found[0]}"
fi

STATE="$AGENTS_DIR/$AGENT/agent.json"
if [ ! -f "$STATE" ]; then
  echo "No agent named $AGENT ($STATE missing)." >&2
  exit 1
fi

PORT="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["app_port"])' "$STATE")"
URL="http://localhost:$PORT"

ready=0
for i in $(seq 1 25); do
  if curl -sf -o /dev/null --max-time 2 "$URL/api/v1/ping"; then ready=1; break; fi
  sleep 1
done
# NOT `exit 0` inside the loop: that ends the whole script on the success path,
# which is why the window stopped appearing and callers fell back to a tab.
if [ "$ready" -ne 1 ]; then
  echo "$AGENT is not answering on $URL after 25s — start it with: ./fauxmarchy load $AGENT" >&2
  exit 1
fi

# Chromium's app mode names the window class after the URL, not after --class
# (an X11-only switch it ignores here), so this is what a window rule must match.
CLASS="chrome-localhost__-Default"

# A separate profile per agent: two windows, two agents, no shared cookies, and
# no interference with the browser you use for everything else.
PROFILE="$DATA_DIR/window-$AGENT"

# Chromium app mode normally routes a second invocation to its existing profile,
# but that behavior is browser-version dependent and can still leave a second
# window. Identify the already-running app first. If Hyprland is available,
# focus its client; otherwise reuse the process and report that focusing is not
# established rather than creating a duplicate.
existing_pid="$(python3 - "$URL" "$PROFILE" <<'PY'
import os
import sys

url, profile = sys.argv[1:]
for entry in os.listdir('/proc'):
    if not entry.isdigit():
        continue
    try:
        command_line = open(f'/proc/{entry}/cmdline', 'rb').read().decode('utf-8', 'replace')
    except (FileNotFoundError, PermissionError):
        continue
    if f'--app={url}' in command_line and f'--user-data-dir={profile}' in command_line:
        print(entry)
        break
PY
)"
if [ -n "$existing_pid" ]; then
  address=""
  if command -v hyprctl >/dev/null 2>&1; then
    address="$(hyprctl clients -j 2>/dev/null | python3 -c '
import json
import sys

try:
    clients = json.load(sys.stdin)
    pid = int(sys.argv[1])
    for client in clients:
        if client.get("pid") == pid:
            print(client.get("address", ""))
            break
except (ValueError, TypeError, json.JSONDecodeError):
    pass
 ' "$existing_pid"
)"
  fi
  active_address() {
    hyprctl activewindow -j 2>/dev/null | python3 -c '
import json
import sys

try:
    active = json.load(sys.stdin)
    print(active.get("address", ""))
except (AttributeError, json.JSONDecodeError):
    pass
'
  }

  focus_address() {
    local target="$1"
    local expression="hl.dsp.focus({ window = hl.get_window(\"address:$target\") })"

    # Hyprland 0.5x evaluates dispatchers as Lua expressions. Keep the older
    # focuswindow form as a fallback for hosts that still expose that syntax.
    if hyprctl dispatch "$expression" >/dev/null 2>&1; then
      for _ in 1 2 3 4 5; do
        if [ "$(active_address)" = "$target" ]; then
          return 0
        fi
        sleep 0.05
      done
    fi
    if hyprctl dispatch focuswindow "address:$target" >/dev/null 2>&1; then
      for _ in 1 2 3 4 5; do
        if [ "$(active_address)" = "$target" ]; then
          return 0
        fi
        sleep 0.05
      done
    fi
    return 1
  }

  if [ -n "$address" ] && command -v hyprctl >/dev/null 2>&1 && focus_address "$address"; then
    echo "Focused existing $AGENT app window ($URL)"
  else
    echo "Reusing existing $AGENT app window ($URL); window focus is unavailable on this host." >&2
  fi
  exit 0
fi

setsid "$BROWSER" \
  --app="$URL" \
  --user-data-dir="$PROFILE" \
  --window-size="$SIZE" \
  --no-first-run \
  --no-default-browser-check \
  >/dev/null 2>&1 &

echo "Opened $AGENT in an app window ($URL)"
echo "Window class: $CLASS  (match this in Hyprland rules, not Fauxmarchy)"
