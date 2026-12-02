#!/bin/bash
# Provision the published Omarchy image into an agent guest.
#
# Run as root inside the guest. Idempotent: safe to re-run on a running agent
# or against the golden image.
#
# What it does:
#   1. makes the account passwordless-sudo
#   2. installs the runtime the interface service and the stream need
#   3. strips the desktop's consumer surface: snapshots, auto-update, idle,
#      lock, status bar, notifications, plymouth
#   4. turns on the accessibility bridge, without which the agent sees an
#      empty desktop
#   5. configures Chromium for CDP and the stream for the browser
set -euo pipefail

USER_NAME="${REAL_USER:-omarchy}"
HOME_DIR="/home/${USER_NAME}"
UID_NUM="$(id -u "$USER_NAME")"
XDG="/run/user/${UID_NUM}"

log() { echo "==> $*"; }

if [ "$(id -u)" -ne 0 ]; then
  echo "provision.sh must run as root" >&2
  exit 1
fi

# Run something inside the user's existing graphical session, so gsettings,
# hyprctl and omarchy see the live compositor.
run_user() {
  runuser -u "$USER_NAME" -- env \
    XDG_RUNTIME_DIR="$XDG" \
    DBUS_SESSION_BUS_ADDRESS="unix:path=${XDG}/bus" \
    WAYLAND_DISPLAY=wayland-1 \
    HOME="$HOME_DIR" \
    PATH="$HOME_DIR/.local/share/mise/shims:/usr/local/bin:/usr/bin" \
    "$@"
}

# ── 1. Account ───────────────────────────────────────────────────────────────

log "Passwordless sudo for ${USER_NAME}"
install -d -m 0755 /etc/sudoers.d
echo "${USER_NAME} ALL=(ALL) NOPASSWD:ALL" > /etc/sudoers.d/99-agent
chmod 0440 /etc/sudoers.d/99-agent
visudo -cf /etc/sudoers.d/99-agent >/dev/null

log "SSH daemon enabled (key auth only; keys are injected per boot)"
systemctl enable sshd >/dev/null 2>&1 || true

# ── 2. Runtime ───────────────────────────────────────────────────────────────

log "Syncing package databases"
pacman -Sy --noconfirm --quiet

log "Installing runtime packages"
# nodejs/npm run the interface service; wayvnc reads the compositor; the
# at-spi and python pieces drive accessibility; grim is the capture path.
pacman -S --needed --noconfirm --quiet \
  nodejs npm wayvnc grim wl-clipboard wtype \
  python python-gobject python-numpy at-spi2-core \
  chromium jq socat 2>&1 | tail -3

log "Installing pnpm"
# Node work in the guest uses pnpm. Installed with --prefix /usr so it lives in
# the image and not in a home volume — the home volume is replaced per agent, and
# anything installed into it at bake time is invisible afterwards.
if command -v npm >/dev/null 2>&1; then
  npm install -g --prefix /usr --silent pnpm@12 >/dev/null 2>&1 || true
fi
if command -v pnpm >/dev/null 2>&1; then
  log "  pnpm $(pnpm --version 2>/dev/null || echo installed)"
else
  log "WARNING: pnpm install failed; npm remains the only package manager"
fi

# noVNC and websockify are AUR-only on Arch. Build them once here so every
# agent overlay starts with a working stream instead of compiling at runtime.
if ! command -v websockify >/dev/null 2>&1; then
  log "Installing noVNC (AUR)"
  runuser -u "$USER_NAME" -- env HOME="$HOME_DIR" \
    yay -S --noconfirm --answerclean None --answerdiff None novnc 2>&1 | tail -3
fi

NOVNC_WEB="$(pacman -Ql novnc 2>/dev/null | awk '/vnc\.html$/{print $2}' | head -1)"
NOVNC_WEB="$(dirname "${NOVNC_WEB}")"
if [ -z "${NOVNC_WEB}" ] || [ ! -d "${NOVNC_WEB}" ]; then
  NOVNC_WEB=/usr/share/webapps/novnc
fi

# ── 3. Strip the consumer surface ────────────────────────────────────────────

log "Opening the guest firewall for the forwarded service ports"
# Omarchy ships ufw with a default-deny policy that only opens SSH. Traffic
# enters through QEMU's slirp gateway, so without these rules the host forward
# listens and nothing answers.
if command -v ufw >/dev/null 2>&1; then
  ufw allow 8080/tcp >/dev/null 2>&1 || true   # interface service + /desktop
  ufw allow 8090/tcp >/dev/null 2>&1 || true   # memory manager UI
  ufw reload >/dev/null 2>&1 || true
fi

log "Disabling snapshots (a snapshot per package install bloats the overlay)"
systemctl disable --now limine-snapper-sync.service >/dev/null 2>&1 || true
systemctl mask limine-snapper-sync.service >/dev/null 2>&1 || true
for t in snapper-timeline.timer snapper-cleanup.timer; do
  systemctl disable --now "$t" >/dev/null 2>&1 || true
  systemctl mask "$t" >/dev/null 2>&1 || true
done

log "Removing packages an agent guest never uses"
# Each entry is a leaf the agent flow has no use for; -Rs also takes the
# dependencies nothing else requires. Keep the list short and justified — a wrong
# removal shows up a few boots later, in an image nobody rebuilt — and check a
# change against a fresh image with `pacman -Rs --print`.
#   libreoffice-fresh      office suite; the desktop is a work surface
#   linux-omarchy-headers  only needed to build out-of-tree kernel modules
#   noto-fonts-cjk         CJK faces; noto-fonts keeps the Latin set
#   superwhisper-bin       host-side dictation, meaningless inside the guest
#   qemu-user-static(-binfmt)  foreign-architecture emulation
# A package something still depends on is logged with pacman's own reason and
# skipped, never forced: the build must not fail because a future image grows a
# new dependency. Note the exact option set — `--quiet` is a *query* flag and
# makes `pacman -R` exit with "invalid option", which is how this block first
# shipped doing nothing at all.
for pkg in libreoffice-fresh linux-omarchy-headers noto-fonts-cjk superwhisper-bin \
           qemu-user-static-binfmt qemu-user-static; do
  pacman -Qq "$pkg" >/dev/null 2>&1 || continue
  if err=$(pacman -Rs --noconfirm "$pkg" 2>&1 >/dev/null); then
    log "  removed $pkg"
  else
    log "  kept $pkg: $(printf '%s' "$err" | head -1)"
  fi
done

# The block above must not be able to fail quietly again: a listed package that
# survives is a bug in this script, so say so in the build output.
for pkg in libreoffice-fresh linux-omarchy-headers noto-fonts-cjk superwhisper-bin \
           qemu-user-static-binfmt qemu-user-static; do
  pacman -Qq "$pkg" >/dev/null 2>&1 && log "  WARNING: $pkg is still installed"
done

log "Disabling Omarchy auto-update timers"
for u in $(systemctl list-unit-files --no-legend 'omarchy*' 2>/dev/null \
             | awk '{print $1}' | grep -E 'update|upgrade' || true); do
  systemctl disable --now "$u" >/dev/null 2>&1 || true
  systemctl mask "$u" >/dev/null 2>&1 || true
done

log "Disabling idle, lock, screensaver, bar and notifications"
# These are session units, so mask them in the user manager.
for u in hypridle.service hyprlock.service omarchy-shell.service quickshell.service omarchy-screensaver.service; do
  run_user systemctl --user mask "$u" >/dev/null 2>&1 || true
done

# Belt and braces: tell Omarchy not to lock or blank, in its own config.
SHELL_JSON="$HOME_DIR/.config/omarchy/shell.json"
if [ -f "$SHELL_JSON" ]; then
  python3 - "$SHELL_JSON" <<'PY'
import json, sys
path = sys.argv[1]
data = json.load(open(path))
idle = data.setdefault("idle", {})
for key in ("lock", "screensaver", "suspend", "hibernate", "shutdown"):
    if key in idle:
        idle[key] = 0
json.dump(data, open(path, "w"), indent=2)
PY
  chown "$USER_NAME:$USER_NAME" "$SHELL_JSON"
fi

log "Disabling plymouth"
systemctl disable --now plymouth-quit-wait.service >/dev/null 2>&1 || true

# ── 4. Accessibility ─────────────────────────────────────────────────────────

log "Enabling the AT-SPI bridge (dconf, session-independent)"
install -d -m 0755 /etc/dconf/profile /etc/dconf/db/local.d
cat > /etc/dconf/profile/user <<'EOF'
user-db:user
system-db:local
EOF
cat > /etc/dconf/db/local.d/00-agent-accessibility <<'EOF'
[org/gnome/desktop/interface]
toolkit-accessibility=true
EOF
dconf update

# GTK3 on Wayland still consults these; harmless where they are ignored.
install -d -m 0755 /etc/environment.d
cat > /etc/environment.d/50-agent-a11y.conf <<'EOF'
GTK_MODULES=gail:atk-bridge
NO_AT_BRIDGE=0
EOF

# ── 5. Browser, stream and service config ────────────────────────────────────

log "Configuring Chromium for CDP"
CHROMIUM_FLAGS="$HOME_DIR/.config/chromium-flags.conf"
install -d -m 0755 "$(dirname "$CHROMIUM_FLAGS")"
cat > "$CHROMIUM_FLAGS" <<'EOF'
--remote-debugging-port=9222
--no-first-run
--no-default-browser-check
--disable-session-crashed-bubble
--disable-features=Translate,MediaRouter
EOF
chown "$USER_NAME:$USER_NAME" "$CHROMIUM_FLAGS"

log "Writing stream and service units"
install -d -m 0755 /opt/open-computer
for d in deliverables uploads logs workspace; do
  install -d -m 0755 "$HOME_DIR/$d"
  chown "$USER_NAME:$USER_NAME" "$HOME_DIR/$d"
done

cat > /etc/systemd/system/open-computer-mount.service <<'EOF'
[Unit]
Description=Mount the 9p services share (dev mode; no-op in prod)
DefaultDependencies=no
After=local-fs.target

[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=/bin/sh -c 'mount -t 9p -o trans=virtio,version=9p2000.L,msize=104857600 open_computer_service /opt/open-computer 2>/dev/null; true'

[Install]
WantedBy=multi-user.target
EOF

cat > /etc/systemd/system/wayvnc.service <<EOF
[Unit]
Description=wayvnc (agent desktop stream)
After=graphical-session.target

[Service]
Type=simple
User=${USER_NAME}
Environment=XDG_RUNTIME_DIR=${XDG}
Environment=WAYLAND_DISPLAY=wayland-1
ExecStart=/usr/bin/wayvnc 127.0.0.1 5900
Restart=always
RestartSec=2

[Install]
WantedBy=multi-user.target
EOF

cat > /etc/systemd/system/websockify.service <<EOF
[Unit]
Description=noVNC websocket bridge (VNC to the browser)
After=wayvnc.service
Wants=wayvnc.service

[Service]
Type=simple
ExecStart=/usr/bin/websockify --web ${NOVNC_WEB} 6080 127.0.0.1:5900
Restart=always
RestartSec=2

[Install]
WantedBy=multi-user.target
EOF

cat > /etc/systemd/system/open-computer.service <<EOF
[Unit]
Description=open-computer interface service
After=network.target wayvnc.service

[Service]
Type=simple
User=${USER_NAME}
WorkingDirectory=/opt/open-computer
ExecStart=/opt/open-computer/start-service.sh
Restart=always
RestartSec=3
Environment=HOME=${HOME_DIR}
Environment=PORT=8080
Environment=XDG_RUNTIME_DIR=${XDG}
Environment=WAYLAND_DISPLAY=wayland-1
Environment=DISPLAY=:0

[Install]
WantedBy=multi-user.target
EOF

cat > /etc/systemd/system/memory-manager.service <<EOF
[Unit]
Description=open-computer memory manager UI
After=network.target

[Service]
Type=simple
User=${USER_NAME}
WorkingDirectory=/opt/open-computer/memory-manager
ExecStart=/opt/open-computer/memory-manager/start.sh
Restart=always
RestartSec=3
Environment=HOME=${HOME_DIR}
Environment=PORT=8090

[Install]
WantedBy=multi-user.target
EOF

cat > /etc/systemd/system/open-computer-health.service <<EOF
[Unit]
Description=open-computer boot health check
After=graphical-session.target wayvnc.service
Wants=wayvnc.service

[Service]
Type=oneshot
RemainAfterExit=yes
User=${USER_NAME}
Environment=XDG_RUNTIME_DIR=${XDG}
Environment=DBUS_SESSION_BUS_ADDRESS=unix:path=${XDG}/bus
Environment=WAYLAND_DISPLAY=wayland-1
# The check waits for the session to come up; cap it so a stuck capture can
# never leave the unit "activating" forever.
TimeoutStartSec=300
ExecStart=/usr/local/bin/agent-health-check

[Install]
WantedBy=multi-user.target
EOF

log "Installing the health check"
cat > /usr/local/bin/agent-health-check <<'EOF'
#!/bin/bash
# Fail loudly rather than hand the agent a black or typeless desktop.
#
# Runs at boot, which is well before the SDDM→Hyprland session exists, so it
# retries for a couple of minutes before calling it broken.
set -uo pipefail
export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"
export WAYLAND_DISPLAY="${WAYLAND_DISPLAY:-wayland-1}"
export HYPRLAND_INSTANCE_SIGNATURE="${HYPRLAND_INSTANCE_SIGNATURE:-$(ls "$XDG_RUNTIME_DIR/hypr" 2>/dev/null | head -1)}"

check() {
  local fail=0
  pgrep -x Hyprland >/dev/null || { echo "agent-health: no Hyprland session" >&2; fail=1; }
  pgrep -x wayvnc >/dev/null || { echo "agent-health: wayvnc not running" >&2; fail=1; }
  # Read the kernel's input list rather than asking the compositor: hyprctl
  # needs HYPRLAND_INSTANCE_SIGNATURE, which the session may not have exported,
  # and a missing keyboard is what makes focus and typing no-op silently.
  grep -qi 'USB Keyboard' /proc/bus/input/devices || {
    echo "agent-health: no USB keyboard; focus and typing will silently fail" >&2; fail=1; }

  # The functional graphics test: wlr-screencopy must return a frame, and the
  # frame must not be blank. A black 1280x800 PNG compresses to a few hundred
  # bytes; a real desktop is hundreds of kilobytes.
  local png="/tmp/agent-health-$$.png"
  if timeout 10 grim "$png" 2>/dev/null; then
    local size
    size=$(stat -c %s "$png")
    if [ "$size" -lt 20000 ]; then
      echo "agent-health: screencopy returned a blank frame (${size} bytes)" >&2
      fail=1
    fi
  else
    echo "agent-health: grim could not capture; wlr-screencopy is broken" >&2
    fail=1
  fi
  rm -f "$png"
  return "$fail"
}

for _ in $(seq 1 30); do
  if check >/dev/null 2>&1; then exit 0; fi
  sleep 3
done

check
exit 1
EOF
chmod 0755 /usr/local/bin/agent-health-check

log "Installing accessibility helpers"
# These are the whole input path; a missing one makes the tools fail later, so
# say so now instead of installing what is there and carrying on.
for f in a11y-harvest a11y-action a11y-window a11y-tree; do
  if [ -f "/tmp/$f.py" ]; then
    install -m 0755 "/tmp/$f.py" "/usr/local/bin/$f"
  else
    log "WARNING: /tmp/$f.py was not staged; /usr/local/bin/$f will be missing"
  fi
done
if [ -f /tmp/curl-wrapper.sh ]; then
  install -m 0755 /tmp/curl-wrapper.sh /usr/local/bin/curl
fi

log "Installing the pi harness"
# The service drives pi over RPC; without it every prompt dies at spawn.
# root has no npm and no mise on PATH, so install as the user in a login shell,
# then publish the resolved binary where the systemd unit will find it.
if command -v npm >/dev/null 2>&1; then
  npm install -g --silent @earendil-works/pi-coding-agent@1.5.2 >/dev/null 2>&1 || true
else
  runuser -u "$USER_NAME" -- bash -lc 'npm install -g --silent @earendil-works/pi-coding-agent@1.5.2' >/dev/null 2>&1 || true
fi
PI_BIN="$(su - "$USER_NAME" -c 'command -v pi' 2>/dev/null | tail -1 || true)"
[ -z "$PI_BIN" ] && PI_BIN="$(command -v pi 2>/dev/null || true)"
# Re-running provisioning must not point the link at itself. `command -v pi`
# resolves through /usr/local/bin first, so on a second pass it returns the very
# link written below, and `ln -sf` happily creates /usr/local/bin/pi -> itself:
# every launch then dies with `spawn ELOOP`. Resolve to the real binary.
if [ "$PI_BIN" = "/usr/local/bin/pi" ] || [ -L "$PI_BIN" ]; then
  PI_BIN="$(readlink -f "$PI_BIN" 2>/dev/null || true)"
fi
case "$PI_BIN" in
  ''|/usr/local/bin/pi|/usr/local/bin/*) PI_BIN=/usr/bin/pi ;;
esac
[ -x "$PI_BIN" ] || PI_BIN=/usr/bin/pi
if [ -x "$PI_BIN" ]; then
  ln -sfn "$PI_BIN" /usr/local/bin/pi
  log "  pi $(/usr/local/bin/pi --version 2>/dev/null | head -1) → /usr/local/bin/pi"
else
  log "  WARNING: pi install failed; the pi harness will not run"
fi

log "Setting a dark theme"
run_user omarchy theme set matte-black >/dev/null 2>&1 || true

# Codex comes through mise, and mise's shims directory is nowhere on the service's
# PATH (systemd gives it /usr/local/bin and /usr/bin). Without this the codex
# harness spawns ENOENT while `codex` works fine in a login shell — the same shape
# of failure as the pi self-link. Expose it where the service looks, and only if
# the harness is actually present: no harness is installed just to fill a slot.
CODEX_SHIM="$HOME_DIR/.local/share/mise/shims/codex"
if [ -x "$CODEX_SHIM" ]; then
  CODEX_TARGET="$(readlink -f "$CODEX_SHIM" 2>/dev/null || true)"
  case "$CODEX_TARGET" in
    ''|/usr/local/bin/*) CODEX_TARGET="" ;;
  esac
  if [ -n "$CODEX_TARGET" ]; then
    ln -sfn "$CODEX_SHIM" /usr/local/bin/codex
    log "  codex $(/usr/local/bin/codex --version 2>/dev/null | head -1) → /usr/local/bin/codex"
  else
    log "  WARNING: codex shim does not resolve to a real binary; not linked"
  fi
else
  log "  codex not installed; the codex harness will not run"
fi

# Codex defaults to reasoning effort xhigh, which costs 30-60 s before the first
# token — the wrong default for a chat box someone is typing into. A fresh image
# has no ~/.codex/config.toml at all (Codex writes one on first run), so this
# creates it rather than waiting for a file that is not there yet.
if [ -d "$HOME_DIR/.codex" ]; then
  EFFORT_LINE="$(bash /tmp/guest-codex-defaults "$HOME_DIR" medium)"
  chown "$USER_NAME:$USER_NAME" "$HOME_DIR/.codex/config.toml"
  log "  codex reasoning effort → $(printf '%s' "$EFFORT_LINE" | cut -d'"' -f2)"
fi

log "Matching the host's key repeat"
# Hyprland owns key repeat in this image (repeat_rate per second, repeat_delay
# in ms). Omarchy's own default is 40/250 — noticeably twitchier than the 30/400
# most people settle on locally — and its user file ships those values commented
# out, so the guest ran at Omarchy's setting. Someone typing into a guest they
# also use locally expects the keys to feel the same, so the golden image
# carries the host's values. Override with OC_KEY_REPEAT_RATE/DELAY at build.
INPUT_LUA="$HOME_DIR/.config/hypr/input.lua"
KEY_REPEAT_RATE="${OC_KEY_REPEAT_RATE:-30}"
KEY_REPEAT_DELAY="${OC_KEY_REPEAT_DELAY:-400}"
if [ -f "$INPUT_LUA" ]; then
  if grep -q "matched to the workstation driving this guest" "$INPUT_LUA"; then
    log "  already set in $(basename "$INPUT_LUA")"
  else
    cat >> "$INPUT_LUA" <<LUA

-- Keyboard repeat, matched to the workstation driving this guest.
hl.config({
  input = {
    repeat_rate = ${KEY_REPEAT_RATE},
    repeat_delay = ${KEY_REPEAT_DELAY},
  },
})
LUA
    chown "$USER_NAME:" "$INPUT_LUA"
    log "  repeat_rate=${KEY_REPEAT_RATE} repeat_delay=${KEY_REPEAT_DELAY}"
  fi
else
  log "  WARNING: $INPUT_LUA missing; key repeat stays at the Hyprland default"
fi

log "Making floating windows the default layout"
# Omarchy's workspace modes are dwindle (its name for tiling), scrolling and
# floating. Tiling suits a workstation with a physical keyboard; it suits a guest
# driven through a browser badly, because a tiled window has no titlebar and the
# only way to move it is a Super drag the host compositor eats. Floating gives
# ordinary windows — their own size, their own position, movable by their own
# decoration — which is what a desktop in a browser tab should look like.
MODES_DIR="$HOME_DIR/.local/state/omarchy/workspace-layouts"
install -d -o "$USER_NAME" -g "$USER_NAME" -m755 "$MODES_DIR"
printf 'o.workspace_mode({ default = "floating" })\n' >"$MODES_DIR/default.lua"
chown "$USER_NAME:" "$MODES_DIR/default.lua"
log "  default workspace mode = floating"

log "Moving the bar to the bottom"
# Windows-like placement: the bar sits at the bottom like a taskbar. This is the
# user's shell.json, so it stays editable afterwards — it is a default, not a
# lock. Verified by screenshot: a uniform strip at the bottom edge, not the top.
SHELL_JSON="$HOME_DIR/.config/omarchy/shell.json"
if [ -f "$SHELL_JSON" ]; then
  CURRENT_BAR="$(jq -r '.bar.position // "top"' "$SHELL_JSON" 2>/dev/null || echo top)"
  if [ "$CURRENT_BAR" = "bottom" ]; then
    log "  bar already at the bottom"
  else
    jq '.bar.position = "bottom"' "$SHELL_JSON" >/tmp/shell.json.new \
      && install -m644 -o "$USER_NAME" -g "$USER_NAME" /tmp/shell.json.new "$SHELL_JSON" \
      && log "  bar position: ${CURRENT_BAR} → bottom" \
      || log "  WARNING: could not move the bar"
    rm -f /tmp/shell.json.new
  fi
else
  log "  WARNING: $SHELL_JSON missing; bar stays where it is"
fi

log "Pinning Omarchy"
# The image is the unit of update. An agent that runs omarchy-update drifts away
# from the version this fork was tested against, and a rolling pacman -Syu can
# pull compositor or portal changes out from under wayvnc/websockify. Pin the
# package and refuse the updater; moving forward means rebuilding the image.
PINNED_OMARCHY="$(pacman -Q omarchy 2>/dev/null | awk '{print $2}' || true)"
# IgnorePkg is an [options] directive; appending it to the end of pacman.conf
# lands it in whatever repo section happens to be last and pacman ignores it.
if grep -qE '^IgnorePkg[[:space:]]*=.*(^|[[:space:]])omarchy([[:space:]]|$)' /etc/pacman.conf; then
  log "  already pinned in pacman.conf"
elif grep -qE '^IgnorePkg[[:space:]]*=' /etc/pacman.conf; then
  sed -i -E 's/^IgnorePkg[[:space:]]*=[[:space:]]*/IgnorePkg = omarchy /' /etc/pacman.conf
  log "  added omarchy to the existing IgnorePkg list"
else
  sed -i '/^\[options\]/a IgnorePkg = omarchy' /etc/pacman.conf
  log "  IgnorePkg = omarchy under [options]"
fi

# Intercept the updater instead of deleting it: an update is the user's call, but
# it must come with a warning and a confirmation, because a rolling pacman -Syu
# pulls compositor, portal and shell changes out from under wayvnc/websockify,
# the viewer's Super translation and the harness units. `omarchy update` runs
# `script -qefc /usr/bin/omarchy-update` by absolute path, so the /usr/local/bin
# name alone is not enough — install the guard over both.
GUARD=/tmp/guest-omarchy-update
if [ -f "$GUARD" ]; then
  install -d -m755 /usr/local/libexec/fauxmarchy
  # Preserve the real updater once; a rerun must not copy the guard onto itself.
  if ! grep -q "Fauxmarchy: this guest is a pinned image" /usr/bin/omarchy-update 2>/dev/null; then
    install -m755 /usr/bin/omarchy-update /usr/local/libexec/fauxmarchy/omarchy-update-real
  fi
  install -m755 "$GUARD" /usr/bin/omarchy-update
  install -m755 "$GUARD" /usr/local/bin/omarchy-update
  log "  omarchy-update → guarded (image at ${PINNED_OMARCHY:-unknown})"
else
  log "  WARNING: $GUARD missing; omarchy-update is not guarded"
fi

# The desktop shell polls this every six hours and badges the bar when it can
# find updates. A pinned guest must not advertise updates it must not take.
if [ -f /tmp/guest-omarchy-update-available ]; then
  install -m755 /tmp/guest-omarchy-update-available /usr/local/bin/omarchy-update-available
  log "  omarchy-update-available → never reports updates (no autonomous check)"
else
  log "  WARNING: update-available stub missing; the bar may still badge updates"
fi

systemctl daemon-reload
systemctl enable wayvnc websockify open-computer memory-manager open-computer-health >/dev/null 2>&1 || true
# Restart anything already running: a websockify that started before noVNC's
# files were in place keeps serving 500s until it is restarted.
systemctl try-restart wayvnc websockify open-computer memory-manager >/dev/null 2>&1 || true

# ── 5b. Harness wiring ───────────────────────────────────────────────────────
# pi loads services/extensions/*.ts directly. Every other harness gets the same
# tool surface through the MCP bridge — registered at launch by the harness
# adapter (services/interface-service/harnesses/hermes.js), not here.
#
# This used to register the MCP server during provisioning, which could never
# work: the bundle is uploaded after provisioning runs, and the harness is
# installed per-user afterwards, so both preconditions were false on every fresh
# image and the guest silently had no desktop tools. Registration now happens
# when a harness that needs it is actually launched.

# ── 5c. The agent's own volume ───────────────────────────────────────────────
# /home lives on a second disk so a rebake can replace the system underneath it
# without taking the agent's logins and files. The mount has to happen before any
# user session, or the session starts against the image's skeleton and the volume
# appears afterwards with the wrong contents in view.
if [ -f /tmp/guest-oc-home-init ]; then
  install -m755 /tmp/guest-oc-home-init /usr/local/bin/oc-home-init
  cat >/etc/systemd/system/oc-home.service <<'UNIT'
[Unit]
Description=Mount the agent's own home volume
DefaultDependencies=no
After=local-fs.target
Before=systemd-user-sessions.service
Requires=local-fs.target

[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=/usr/local/bin/oc-home-init

[Install]
WantedBy=multi-user.target
UNIT
  systemctl daemon-reload
  systemctl enable oc-home.service >/dev/null 2>&1 || true
  log "  home volume: oc-home.service installed (mounts /home by label oc-home)"
else
  log "  WARNING: /tmp/guest-oc-home-init was not staged; /home will stay on the system disk"
fi

# ── 5d. The state manifest tool ───────────────────────────────────────────────
# Installed by the bake's upload step rather than from provisioning files. Checked
# here so a bake that forgot it is loud at build time, not at first tool use.
if [ -x /usr/local/bin/oc-state ]; then
  log "  state manifest: oc-state present"
else
  log "  WARNING: /usr/local/bin/oc-state missing; agents cannot record state"
fi

# ── 6. Tidy ──────────────────────────────────────────────────────────────────

log "Cleaning package caches"
pacman -Scc --noconfirm >/dev/null 2>&1 || true
runuser -u "$USER_NAME" -- bash -c 'yay -Sc --noconfirm >/dev/null 2>&1 || true'
rm -rf /var/cache/pacman/pkg/* /tmp/* 2>/dev/null || true

log "Provisioning complete."
log "  Next: install the service into /opt/open-computer, then compact the image."
