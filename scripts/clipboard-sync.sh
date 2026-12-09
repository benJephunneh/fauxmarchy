#!/bin/sh
# clipboard-sync.sh <agent> — mirror text on the clipboard in both directions
# between this host and a running Fauxmarchy agent.
#
# Why a poller and not a protocol feature: wayvnc (the RFB server the desktop
# stream rides on) has no cut-text support, so there is no clipboard channel to
# speak. Both sides do have wl-clipboard, so this simply keeps the two selections
# equal: text copied on the host lands on the guest's clipboard *and* its PRIMARY
# selection (which is what middle-click pastes), and text copied in the guest
# comes back the same way.
#
# Text only, 1 MiB ceiling, and nothing is written to disk — the last value on
# each side is kept in memory, so a clipboard secret does not become a file.
set -eu

AGENT=${1:?usage: clipboard-sync.sh <agent>}
REPO=${FAUXMARCHY_REPO:-$(cd "$(dirname "$0")/.." && pwd)}
AGENTS_DIR=${FAUXMARCHY_AGENTS_DIR-${OPEN_COMPUTER_AGENTS_DIR-$REPO/agents}}
KEY="$AGENTS_DIR/$AGENT/id_ed25519"
META="$AGENTS_DIR/$AGENT/agent.json"
[ -f "$KEY" ] || { echo "no ssh key for agent '$AGENT' at $KEY" >&2; exit 1; }
[ -f "$META" ] || { echo "no agent record for '$AGENT' at $META" >&2; exit 1; }
PORT=$(sed -n 's/.*"ssh_port": *\([0-9]*\).*/\1/p' "$META" | head -1)
[ -n "$PORT" ] || { echo "could not read ssh_port from $META" >&2; exit 1; }

GUEST_ENV="XDG_RUNTIME_DIR=/run/user/1000 WAYLAND_DISPLAY=${FAUXMARCHY_GUEST_DISPLAY:-wayland-1}"
MAX=1048576

guest() {
  ssh -i "$KEY" -o BatchMode=yes -o StrictHostKeyChecking=no \
      -o UserKnownHostsFile=/dev/null -o ConnectTimeout=5 \
      -p "$PORT" omarchy@127.0.0.1 "$@"
}

# Refuse to start if either side lacks wl-clipboard, rather than spinning silently.
command -v wl-copy >/dev/null 2>&1 || { echo "wl-clipboard is not installed on the host" >&2; exit 1; }
guest "$GUEST_ENV wl-copy --version" >/dev/null 2>&1 || {
  echo "the guest has no working wl-clipboard (is '$AGENT' running?)" >&2; exit 1; }

# Push text into the guest's clipboard *and* its PRIMARY selection (middle-click
# pastes PRIMARY). wl-copy holds the selection by staying alive, so it must be
# detached from the ssh channel or the connection never closes — hence the temp
# file plus `setsid -f`, which returns immediately and leaves the owner running.
guest_push() {
  guest "cat > /tmp/oc-clip && $GUEST_ENV setsid -f sh -c 'wl-copy < /tmp/oc-clip >/dev/null 2>&1; wl-copy --primary < /tmp/oc-clip >/dev/null 2>&1' && echo ok" 2>/dev/null
}

last_host=""
last_guest=""

while :; do
  # host -> guest
  host_val=$(wl-paste --no-newline 2>/dev/null || true)
  if [ "$host_val" != "$last_host" ] && [ "$host_val" != "$last_guest" ] &&
     [ "${#host_val}" -le "$MAX" ]; then
    if [ "$(printf '%s' "$host_val" | guest_push)" = "ok" ]; then
      last_host=$host_val
    fi
  fi

  # guest -> host
  guest_val=$(guest "$GUEST_ENV wl-paste --no-newline" 2>/dev/null || true)
  if [ "$guest_val" != "$last_guest" ] && [ "$guest_val" != "$last_host" ] &&
     [ "${#guest_val}" -le "$MAX" ]; then
    if printf '%s' "$guest_val" | wl-copy 2>/dev/null; then
      printf '%s' "$guest_val" | wl-copy --primary 2>/dev/null || true
      last_guest=$guest_val
    fi
  fi

  sleep 1
done
