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
  mapfile -t found < <(ls -1 "$ROOT/agents" 2>/dev/null)
  if [ "${#found[@]}" -ne 1 ]; then
    echo "Choose an agent: scripts/window.sh <name>  (found: ${found[*]:-none})" >&2
    exit 1
  fi
  AGENT="${found[0]}"
fi

STATE="$ROOT/agents/$AGENT/agent.json"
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
  echo "$AGENT is not answering on $URL after 25s — start it with: ./open-computer up $AGENT" >&2
  exit 1
fi

# Chromium's app mode names the window class after the URL, not after --class
# (an X11-only switch it ignores here), so this is what a window rule must match.
CLASS="chrome-localhost__-Default"

# A separate profile per agent: two windows, two agents, no shared cookies, and
# no interference with the browser you use for everything else.
setsid "$BROWSER" \
  --app="$URL" \
  --user-data-dir="$DATA_DIR/window-$AGENT" \
  --window-size="$SIZE" \
  --no-first-run \
  --no-default-browser-check \
  >/dev/null 2>&1 &

echo "Opened $AGENT in an app window ($URL)"
echo "Window class: $CLASS  (match this in Hyprland rules, not Fauxmarchy)"
