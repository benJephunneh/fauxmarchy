# Fauxmarchy — Omarchy guest

Fauxmarchy is an independent Linux/KVM project founded on the **Omarchy**
operating system. It began as a derivative of
[Mintplex-Labs/open-computer](https://github.com/Mintplex-Labs/open-computer),
whose architecture and attribution remain preserved here. Fauxmarchy gives the
agent an Omarchy desktop instead of Debian/XFCE and boots a preinstalled image
instead of walking an installer.

The agent still gets its own QEMU machine with a live desktop you can watch; what
changed is the guest and every layer between the host and it.

## Requirements

```
x86-64 Linux host with /dev/kvm and a DRM render node (/dev/dri/renderD128)
QEMU/KVM (qemu-desktop on Arch), curl, OpenSSH, socat, ImageMagick (for probes)
Node.js and npm (to build the CLI)
```

virgl is not optional. A GPU-less guest starts Hyprland, reports a monitor, and
scans out pure black — see "Troubleshooting".

### Disk space

Fauxmarchy stores one provisioned Omarchy image for all instances, rather
than making a full copy of the operating system for each. Each instance
has a writable QCOW2 system overlay and, ordinarily, its own QCOW2 home
volume. These images grow as blocks are written; their virtual capacities
are not amounts reserved on the host.

| Storage | Size or capacity |
| --- | --- |
| Pinned Omarchy image download | 4,182,376,448 bytes (4.18 GB, or 3.90 GiB), shared by all instances |
| Provisioned shared image | About 4 GB after compaction in an earlier documented build; the current size depends on provisioning |
| System disk per instance | 40 GiB virtual capacity, with only changed blocks stored in the overlay |
| Home volume per instance | 16 GiB virtual capacity by default; allocated as needed |
| Home archive or copy | Additional space for a copy of the home image |

The first build also requires room for the checkout, npm dependencies,
unpacked kernel files, package installation, and temporary image files.
In particular, compaction writes a replacement image before removing
the old one, and a new download may coexist with an existing image.
Allow about 20 GiB of free host disk space for image preparation, and
budget a further 10 GiB per modest development instance as a starting
point: about 30 GiB for one instance, or 50 GiB for three. These are
planning allowances, not measured minimum requirements or measured
average consumption. Large source trees, build outputs, containers,
package caches, and agent logs may require substantially more space.
A default instance presents 56 GiB of total virtual disk capacity;
its host allocation can approach that amount, with image overhead,
as both disks fill. The shared base and archives require additional
space.

To inspect the home volume as seen by the guest, use the CLI:

```bash
fauxmarchy list --usage
fauxmarchy usage dev
```

The usage commands report virtual home capacity and, for a reachable
running instance, filesystem usage within the guest. They do not
report total host disk consumption. To increase the home capacity by
4 GiB, use `fauxmarchy resize dev +4G`. Resizing does not immediately
allocate all the additional space, and shrinking is not supported. To choose a different default for new
home volumes, set `FAUXMARCHY_HOME_DISK_SIZE` before creation, for
example to `24G`.

To measure the space occupied on the host, run the following from the
installed product (or the development checkout if operating it directly)
after preparing the image and creating an instance named
`dev`:

```bash
du -sh master/base_image master/unpacked agents
du -h agents/dev/disk.qcow2 agents/dev/home.qcow2
df -h .
```

The paths above assume the default storage locations and a locally owned
home volume. If you set `FAUXMARCHY_BASE_DIR`, `FAUXMARCHY_UNPACKED_DIR`,
or `FAUXMARCHY_AGENTS_DIR`, inspect those locations instead; include any
externally attached home volumes and archives separately. On a
copy-on-write host filesystem, per-file allocated sizes may include
shared extents, so their sum need not equal exclusive physical
consumption. Monitor free space on the actual host filesystems.
Unloading an instance retains its disks, and deleting files inside an
instance does not necessarily reclaim the corresponding host allocation.

## Quick start

```bash
git clone https://github.com/benJephunneh/fauxmarchy.git
cd fauxmarchy
bash scripts/install.sh
# Pass your host harness's Skills directory; omit the argument for the fallback.
bash "$HOME/.local/share/fauxmarchy/scripts/install-skill.sh"
"$HOME/.local/bin/fauxmarchy" image build
"$HOME/.local/bin/fauxmarchy" create myagent -o
```

See [Getting started](README.md#getting-started) for the agent installation prompt,
other harnesses, safe Skill updates, and guest authentication. Do not rebuild an
existing shared image merely to update the host-side Skill.

The source repository and installed product are separate. Clone the source
wherever you keep repositories. The default installed product is
`~/.local/share/fauxmarchy/`, with its CLI launcher at
`~/.local/bin/fauxmarchy` and host Skill in the harness's designated user-level Skills directory
(falling back to `~/.agents/skills/fauxmarchy/` when none is specified).
See [Getting started](README.md#getting-started) for the installation
and discovery procedure.

`scripts/install.sh` exports the selected source commit without Git
history or uncommitted files, builds in a staging directory beside the
installation, then publishes the built tree and registers its launcher.
The distribution includes the image manifest, provisioning and service
sources, scripts, documentation, and Skill needed to operate the product.
Its runtime root is the installed tree, so the default base, kernel, and
instance storage remain relative to that tree. Explicit storage overrides
are honored. Removing the source repository does not remove installed
software or instances.

For development, run `bash scripts/bootstrap.sh` from a source checkout.
This builds the CLI in place without installing it or changing the host
launcher. `./fauxmarchy` is a symlink into `cli/dist`, which dangles
until the build. Invoke that checkout's CLI directly for development;
its default state paths are local to the checkout. The low-level
`scripts/install-launcher.sh` helper registers a built tree only when
deliberately requested; it refuses a different existing launcher.
Do not register a development checkout by accident.

If it runs, the result is meant to be **this** desktop, not stock Omarchy: floating
windows with a bottom bar, the workstation's key repeat, the version pin, the
update guard, the viewer's keyboard handling and Super translation, and the
harness wiring. All of that is provisioning, and `build` runs it — see below.

Neither the clone nor the fresh installed tree carries a guest image.
`build` downloads the pinned one (4.1 GB, sha256 checked) on first run
and hands off to `base fetch`, which you can also run on its own.

`base fetch` downloads the published preinstalled image and the `unpacked/`
kernel files, verifying the image against its sha256, and records provenance in
`master/base_image/base.json`.

**The guest version is pinned in `master/image.json`** — a version, a URL and a
sha256 — and that file is what `fetch` reads by default. Channel manifests move:
`stable/latest.json` pointed at build 494 while the image this fork was developed
against was build 479, so following the channel would hand a new user a different
guest than the one that works. Updating Omarchy is therefore an edit to
`master/image.json` (bump `version`, `vm.url`, `vm.sha256`, `vm.size` and
`vm.unpacked` together), followed by `base fetch --force` and a rebuild.

- `base fetch --latest` follows `$FAUXMARCHY_CHANNEL` (`stable` or `edge`)
  instead, for trying a newer release deliberately.
- `base fetch --manifest <path|url>` takes an explicit manifest.

The image itself is never committed: `.gitignore` covers `master/base_image/*.qcow2`
and the keypair beside it. A clone downloads Omarchy on first run rather than
carrying 4 GB through git.

## Existing installations and relocation

The fresh installer does not migrate or update existing installations.
It refuses an occupied installation destination, a discovered existing
launcher, or existing runtime state in the source checkout's default
storage directories. Other existing installations must be identified by
the operator before installation. A legacy checkout may contain the
shared QCOW2 image, system overlays, home volumes, SSH keys, and registry
records. Registry records and disk backing chains can contain absolute
paths. Do not move the checkout, repoint the launcher, or change storage
overrides as an ordinary update.

For a deliberate relocation, first resolve the actual installation and
storage paths (including external home volumes), stop every affected
instance and any image-maintenance process, and preserve the original
data and backing image. Reconcile absolute registry paths, QCOW2 backing
chains, the base identity, the host launcher, and any plugin or service
references. Verify that the same instances and home volumes are available
and boot correctly before retiring the old installation. Do not rebase
against a newly built image, copy authentication files into new guests,
or change the base identity guard to make a relocation appear successful.

No automatic relocation or in-place product upgrade is provided by the
fresh installer. Bootstrap and the launcher and Skill helpers do not
migrate instances. If launcher registration fails after the staged tree
has been installed, resolve the reported conflict and run the installed
tree's `scripts/install-launcher.sh`; do not delete the installed tree
to work around a conflict.

## How a guest is put together

```
master/base_image/base.qcow2   golden image: Omarchy 4.5.0, provisioned, services installed
master/unpacked/               vmlinuz, initrd, cmdline from the same release
agents/<name>/disk.qcow2       thin overlay, backing file = the golden image
agents/<name>/id_ed25519       per-agent SSH key, injected at boot
```

No EFI, no bootloader, no ISO: QEMU boots the image's own kernel, and SSH answers
in about five seconds. Credentials arrive as a systemd credential through SMBIOS
(`tmpfiles.extra`), which writes `authorized_keys` and `/etc/sudoers.d/99-agent`
before the machine is reachable. Nothing is written into the image to make a
boot work, so the same image serves every agent.

Inside the guest:

```
Hyprland + SDDM        desktop (no Omarchy bar, no idle, no lock in the image)
wayvnc    :5900        stream, wlr-screencopy + virtual input
websockify:6080        noVNC bridge, web root /usr/share/webapps/novnc
interface-service :8080   the app itself; /desktop proxies to 6080
memory-manager    :8090
agent-health-check     fails the boot loudly if the desktop is not really there
```

## Provisioning the golden image

`master/setup/provision.sh` is idempotent and runs as root in the guest:

```bash
./fauxmarchy image load
./fauxmarchy image provision     # packages, trims, units, a11y, chromium flags
./fauxmarchy image unload
./fauxmarchy image compact       # fstrim + qcow2 recompress (4.4 GB -> 4.0 GB)
```

It strips the consumer surface — snapshots, auto-update, idle/lock, bar, OSD,
plymouth — because a guest that locks itself looks frozen to the person watching,
and because snapper takes a snapshot on every package install and bloats the
overlay.

**Stop every agent before `base up`.** Each overlay holds a read lock on the
backing file, so QEMU refuses a writable base image while an agent is running
(the CLI names them).

## Installing the service into the image

`services/` is copied to `/opt/open-computer` and its dependencies installed
there (`npm install --omit=dev` in `interface-service` and `memory-manager`).
`build` bakes the bundled variant. `start-service.sh` runs the bundle
(`interface-service.cjs`) and only runs the source tree when `OC_DEV_SOURCE=1`,
so a leftover source directory can never shadow a baked build.

## The web UI

The desktop UI is a single file, `services/public/index.html`, served from the
guest's `/opt/open-computer/public`. Its own styling is upstream's and is left
alone; the Omarchy look comes from `services/public/theme-omarchy.css`, loaded
after the inline sheet so it wins on equal specificity.

That file is deliberately limited to colour, type, radius and borders (Tokyo
Night palette, Inter for UI, JetBrainsMono Nerd Font for mono, 8px radius), with
`!important` on those properties only. Layout, markup and behaviour stay
upstream's, so changes to `index.html` remain cherry-pickable. To restyle, edit
the variables in `:root` — a new palette needs no other edits. To drop the
theme, remove the `<link>` in `index.html`.

## Driving the guest

```bash
./fauxmarchy ssh myagent 'sudo -n id -un'
./fauxmarchy status myagent
./fauxmarchy unload myagent     # graceful shutdown; unresolved state is not force-killed
```

## Reaching a service inside the guest

SSH (`2222`) and the desktop stream (`9800`) are forwarded to host loopback by
QEMU's user networking at boot. A guest service on any other port can be exposed
the same way, without an SSH tunnel, by listing host:guest pairs before the VM
starts:

```bash
FAUXMARCHY_FORWARDS="38890:38886" ./fauxmarchy load myagent
# anything listening on the guest's 127.0.0.1:38886 is now on localhost:38890
```

Comma-separate more pairs (`3000:3000,5433:5432`). Forwards bind `127.0.0.1`
only, exactly like SSH and the desktop stream, so nothing is reachable from the
network. Invalid pairs are ignored with a warning, and the first mapping for a
given host port wins. The forward exists for the lifetime of the VM: it is part
of the QEMU command line, so changing it means stopping and starting the VM.

The forward delivers to the guest's network interface, not its loopback. A
service that listens on `0.0.0.0` or on the guest's own address is reachable
this way; one bound to `127.0.0.1` inside the guest is not, and still needs
`ssh -L` (or a relay inside the guest). Check with `ss -ltn` in the guest before
blaming the forward.

Fauxmarchy does not know or care what listens on those ports — it only carries
the traffic.

## Clipboard between host and guest

wayvnc has no cut-text support, so the desktop stream carries no clipboard. Both
sides do have `wl-clipboard`, so `scripts/clipboard-sync.sh <agent>` keeps the two
selections equal instead:

```bash
scripts/clipboard-sync.sh bb     # leave it running for the session
```

It polls once a second in each direction. Text copied on the host lands on the
guest's **CLIPBOARD and PRIMARY** selections, which is what makes middle-click
paste work inside the guest; text copied in the guest comes back the same way.
Omarchy's own Super+C / Super+V bindings work as soon as the guest clipboard has
the text, because they paste from the guest's selection, not from a protocol.

Constraints worth knowing: text only, 1 MiB ceiling, nothing written to disk (the
last value on each side lives in memory, so a clipboard password does not become
a file). The push uses a temp file and `setsid -f` on the guest side, because
`wl-copy` holds a selection by staying alive and would otherwise keep the ssh
channel open forever.

## Why the guest looks like Windows

Omarchy's tiling isn't a setting on Hyprland, it's a *workspace mode*:
`dwindle`, `scrolling`, or `floating`, switched with `omarchy-hyprland-workspace-layout-default`
and persisted at `~/.local/state/omarchy/workspace-layouts/default.lua`.

The important detail is what the modes do beyond layout: `floating` also loads and
enables **hyprbars**, Vaxry's titlebar plugin (`bar_height 30`, buttons
right-aligned, bar part of the window). So a floating window here has a real
titlebar with minimize, maximize and close — drawn by the plugin, not by the app.
`foot` gets one even though foot itself draws no decorations, which is why the
guest looks like a classic desktop without installing a terminal that draws its
own header bar.

Tiling is a bad fit for a browser-driven guest for a second reason: a tiled window
has no titlebar and the only way to move it is a Super drag, which the host
compositor eats before the guest sees it. Floating sidesteps that entirely.

Provisioning sets `floating` and moves the bar to the bottom, below.

## Logs

Each session writes a JSON-lines trace to `~/logs/<session>.jsonl` in the guest.
Every raw RPC event is recorded, so a three-step subagent run produces roughly
18 MB — the file rotates at 16 MB into `.1`, with `.2` kept and older dropped.
`writeTrace` only stats the file every 200 entries, so rotation costs nothing on
the hot path. Inspecting a run is `grep '"phase":"synthesis"' ~/logs/agent.jsonl`.

## Input and accessibility

Everything that used X11 is now Wayland-native, because none of it exists here:

| Was (Debian/X11) | Is (Omarchy/Wayland) |
| --- | --- |
| `xdotool key` | focus by address, then `wtype -M ctrl -k s` |
| `xdotool type` | `wtype -- "text"` |
| `xdotool click 4/5` (wheel) | `Page_Up`/`Page_Down` on the focused pane |
| `wmctrl -l` | `hyprctl clients -j` |
| `import -window <id>` | `grim -g "x,y wxh"` from the window's geometry |

```
a11y-window list                  # every mapped toplevel, most recent first
a11y-window focus <app>           # hl.dsp.focus by address
a11y-window geometry <app>        # "x,y wxh" for grim
a11y-action <app> click|fill|...  # AT-SPI, unchanged
a11y-action <app> key|type|scroll # focus, then wtype
```

Three consequences worth knowing:

- **Element actions stay AT-SPI.** `click`, `fill`, `set_value`, `select` and
  `do_action` invoke the accessibility action, so they never need coordinates —
  which Wayland clients do not expose anyway.
- **There is no synthetic pointer.** A shell tool cannot move the cursor or emit
  wheel events on wlroots. Scrolling is therefore Page keys on the focused
  window, and there is no click-at-x,y tool.
- **Focus is per window, not per element.** `wtype` types into whatever the
  compositor has focused, so every key/type call raises the target window first.

The health check proves the input path is real by reading `/proc/bus/input/devices`
for the QEMU USB keyboard — the failure mode we hit was focus dispatches
returning `ok` and `wtype` exiting 0 while nothing typed.

## Keyboard repeat

Hyprland owns key repeat in the guest (`repeat_rate` per second,
`repeat_delay` in ms). Omarchy's default is 40/250, which is noticeably twitchier
than the 30/400 most people run locally, and its user config ships the values
commented out. Provisioning appends an explicit `hl.config` block to
`~/.config/hypr/input.lua`, so a guest driven from this workstation repeats keys
at the same speed as the workstation. Override at build time with
`OC_KEY_REPEAT_RATE` and `OC_KEY_REPEAT_DELAY`.

Note that `hyprctl keyword` cannot change these once the Lua config is in use —
Hyprland refuses with "keyword can't work with non-legacy parsers". Edit the file
and let the config reload, or use `hyprctl eval`.

## Keyboard ownership in the viewer
The desktop is an iframe running noVNC, so keystrokes pass through the user's
own browser on the way to the guest. By default that browser keeps Backspace and
Alt+Arrow as "navigate back", which means a user deleting a character in the
guest gets thrown out of the session — the first thing anyone hits.

`vnc_lite.html` therefore claims the keyboard at two levels:

- a capture-phase `keydown` guard that calls `preventDefault()` on Backspace and
  Alt+Left/Right. Nothing in that document is a local text field, so it is
  unconditional, and it works in every browser. The parent UI's own inputs are in
  a different document and keep normal editing behaviour.
- `navigator.keyboard.lock()` on the first pointer-down into the desktop, where
  the browser supports it (Chrome, Edge). That also takes Ctrl+W, Ctrl+T and the
  rest. Firefox and Safari have no Keyboard Lock API; the guard above still
  covers navigation. Escape releases the lock, so it is re-taken on the next
  click into the desktop.

Note the deliberate split: the prompt bar and sidebar are ordinary browser UI and
should swallow their own shortcuts. Only the desktop surface grabs the keyboard.

Extensions are a separate matter: Vimium-style tools register their listeners at
document start, before any page script, so a page cannot block them without
breaking its own input. The UI therefore tells the user instead of fighting: the
first click into the desktop shows a one-time note (remembered in localStorage)
naming the exclusion pattern `*://localhost:9800/*` and the `i` insert-mode key.
Exclusions only take effect after the tab is reloaded.

## Super, in a browser

Omarchy is a Super-driven desktop — Super+Return for a terminal, Super+drag to
move a window, Super+Space for the menu. None of that works when the desktop is
viewed in a browser: the host compositor claims Super before the page sees it, and
Super+drag moves the *browser* window. Keyboard Lock does not fix it either; that
captures keys the browser would handle, not keys the compositor eats first.

So the viewer translates **right Alt into Super**, in `vnc_lite.html`, before
noVNC forwards anything:

- the `AltRight` keydown/keyup is swallowed and re-dispatched as a synthetic
  `Meta` event on the screen element, where noVNC's own handler picks it up;
- because noVNC tracks that press, the pointer modifier mask carries Mod4 as well,
  so Super+drag works and not just Super chords;
- dispatching on `document` is not enough — noVNC listens on the screen element,
  and an event dispatched on document never reaches it.

Right Alt is the choice because it is unused on a US layout and sits where the
Windows key does on most keyboards. Physical right-Alt is therefore no longer
AltGr in the guest; this lives in the viewer, not the image, so the golden image
keeps ordinary Omarchy key handling.

Do not solve this with the guest's XKB options. The noVNC path arrives through a
virtual keyboard that carries its own keymap, so `kb_options` remaps only the
physical USB keyboard and never touches browser keystrokes — the fix looks
correct and does nothing.

## Troubleshooting

| Symptom | Cause |
| --- | --- |
| Black desktop, `grim` hangs | booted without virgl. Check `dmesg \| grep +virgl`; use `virtio-vga-gl` + `egl-headless,rendernode=` |
| Focus dispatches return ok, nothing types | the guest has no USB keyboard device (`-device usb-kbd`); `hyprctl devices` shows only `power-button` |
| Host port listens, nothing answers | guest `ufw` is default-deny; provisioning allows 8080/8090 |
| `/desktop` returns 504 | websockify started before noVNC's files existed; `systemctl restart websockify` |
| `Permission denied (publickey)` right after create | first boot restarts sshd; the CLI now waits for a real session |
| `virgl is not yet migratable` on `savevm` | expected: snapshot-to-disk is impossible with a GPU-backed desktop |
| `qemu-system-x86_64` dies with SIGSEGV, no guest error | known upstream bug in the GL teardown path: `libEGL_mesa → egl_cleanup → qemu_display_cleanup → qemu_cleanup`, seen on qemu 11.1.2 + Mesa 26.2.5 + virglrenderer 1.3.0 with amdgpu. Not OOM, not an Omarchy fault. `coredumpctl info` shows the stack; `qemu-img check` on the disks still passes. Use `--graphics vnc` for a run that must not hit the GL path |

The GL teardown crash is worth reporting upstream (qemu/Mesa/virglrenderer) if you
can reproduce it on demand, with the sanitized command line, those versions, the
GPU model and the backtrace. An unclean exit can lose guest writes that were
never flushed, so check the guest's journal after one before assuming a file is
gone.

## First run

```bash
git clone https://github.com/benJephunneh/fauxmarchy && cd fauxmarchy
bash scripts/bootstrap.sh          # host prereqs, npm install, build the CLI
./fauxmarchy image build              # download, provision, bake, compact (~4 GB)
./fauxmarchy start              # create an agent if none, start it, print the URL
```

`start` exists because the four-step sequence is where a new user stops. It creates
an agent on the `codex` harness by default — the one harness that needs no API key —
then opens the desktop **in its own window** and prints the single step that follows:
Config → **Log in to Codex**, enter the code at `https://auth.openai.com/codex/device`.

The window is Chromium's app mode: no tabs, no address bar, a private profile under
`~/.local/share/fauxmarchy/window-<agent>`, so it cannot see or disturb the browser
you use for everything else. `--no-window` starts the agent without one, and
`scripts/window.sh <agent>` opens it later; `scripts/window.sh --install` adds a
launcher entry.

Chromium's app mode names the window from the URL, not from `--class`, so a
Hyprland rule must match `chrome-localhost__-Default`. `--window-size` is ignored
too; size it with a window rule.

The HTTP API those pieces use — and anything else you build — is documented in
[`docs/API.md`](docs/API.md), with response shapes taken from a running agent.

The name in the browser tab and header is **Fauxmarchy**; the upstream names appear
only where attribution belongs (README). AGPL-3.0 permits the rename; it does not
permit dropping the license, the copyright notices, or — when the desktop is offered
to other people over a network — withholding the corresponding source.

## Conversation memory, one process per turn

Codex and Hermes run one process per turn, so the conversation lives on their
side as a thread id, and the service has to resume it. For a long time it did not,
and the symptom was indistinguishable from a forgetful model: each turn started a
fresh thread, so an agent would answer "Do you remember the e-mail address I just
gave you?" with "I don't see an email address in this conversation."

The cause was the resume key. `session/hypervisor.js` mints `task-<timestamp>-<rand>`
per prompt and the resume map was keyed on that, so `codex exec resume` was never
reached. Two further traps hid it:

- The chat-session id is reminted at every boot, so keying on that only moves the
  amnesia from every turn to every restart.
- `codex exec resume` has its own option set and rejects `-C` with
  `error: unexpected argument '-C' found`, which surfaces as "Agent process
  exited with code 2 without producing output".

What the code does now: the resume map is keyed on `workspace.id` (`ws_<agent>`),
which outlives turns and restarts; it is persisted to
`~/.local/state/open-computer/resume-ids.json`; `POST /api/v1/new-session` clears
that entry so a new chat really starts a new thread; and `-C` is passed only on a
fresh turn.

Proving it needs both directions. Memory that appears is not evidence on its own —
a passing test that would pass without the fix proves nothing:

```text
"Remember 57." → restart the service → "Which number?" → 57   (with fix)
"Remember 41." → restart the service → "Which number?" → "I do not know"  (map cleared)
```

## Codex, on a ChatGPT login (no API billing)

The chat box normally needs an API key, because pi and Hermes both authenticate
with one. Codex does not: `codex login` binds it to a ChatGPT subscription, so
per-token billing never enters the picture. The guest is set up for it.

```bash
./fauxmarchy harness myagent native    # or create with --harness native
```

Then, in the guest's own terminal (the desktop you see in the viewer):

```bash
codex login        # prints a URL; the account is the entitlement, not an API key
```

What happens after that: the chat box runs Codex as the primary agent, and Codex
reaches the desktop through the same MCP server the other harnesses use — its
tools are declared in `~/.codex/config.toml` at launch, since provisioning runs
before either the bundle or the harness exists.

Three details that are load-bearing, each found by watching it fail:

- `-m` is not passed. The sandbox's model setting is an API-provider name, and
  Codex refuses those on a ChatGPT account.
- `OPENAI_API_KEY`/`OPENAI_BASE_URL` are stripped from Codex's environment. The
  service exports them for pi, and Codex honours them — silently swapping the
  subscription for the configured endpoint, which answers "Got it." and runs no
  tools.
- Preflight skips delegation for any harness that is not pi. Delegation asks the
  primary model to call `propose_delegation`, a pi extension; without it a turn
  ends with "I couldn't call propose_delegation" and the request sits pending.

Verified in a guest: `uname -r` executed through the chat box, and `app_windows`
returned the live window list (`foot — omarchy@omarchy-test:~ at 206,104 820x544`).

### Fast mode is off, deliberately

Codex's catalog makes the `priority` ("Fast", 1.5x speed) service tier the
default on GPT-6 and Luna, and on a ChatGPT login it bills at 2.5x the standard
credit rate. A fresh install therefore starts on the expensive tier without being
asked. The adapter passes `-c service_tier="standard"` on every turn, which beats
whatever `config.toml` says, and provisioning also writes `service_tier =
"standard"` so the file agrees. `/fast` in Codex's own TUI still works for anyone
who wants the speed.

The tier buys latency and never quality: same model, same weights, same reasoning
effort. Verified by a one-word turn with `RUST_LOG=debug`, where the request
carried `service_tier":"unset"`.

### Model and effort, chosen in the panel

Codex's model names are not ours to hardcode. The catalog already carries twelve
slugs and gains new ones between releases, so the config panel reads
`codex debug models` from the installed binary and offers what the account can
actually use. Picking one writes `model` and `model_reasoning_effort` into that
agent's `~/.codex/config.toml` and applies to the next turn.

Two constraints the picker respects, both learned the hard way:

- **Effort levels differ per model.** `ultra` exists on `gpt-6.2-sol` and not on
  `gpt-6-luna`; choosing a model rebuilds the effort list rather than offering a
  level the turn would reject.
- **Top-level keys must precede tables.** A `model` line written after a
  `[mcp_servers.open-computer]` header is silently ignored, which is why the
  writer inserts above the first table and a regression test asserts the position.

Nothing is baked into the image: a new user gets the account default until they
choose, which is the only default that survives a year.

## The state manifest

The user-facing term for the shareable declaration is *environment manifest*,
and the manifest with its accompanying files is an *environment package*.
The following design record retains the implemented recipe terminology,
including `recipe.json`, the existing CLI, and internal state identifiers.
The adopted name `environment.json` awaits implementation; see the
[CLI transition](docs/cli-transition.md).

A guest disk is a block diff against one base image: it cannot be paired with a
different Omarchy, and it is gigabytes to copy. So what the machine *is supposed
to be* is recorded as intent in a small journal instead, and a fresh machine can
be converged to it later. `docs/design/state.md` is the design; this is what
exists today.

`oc-state` (in the guest at `/usr/local/bin/oc-state`, source
`services/state/oc-state.js`) keeps these things in `~/.fauxmarchy/`:

- `journal.jsonl` — append-only events, the truth. `{ts, writer, area, key,
  value, why, verify, artifact}`; later events for an area/key win, all are kept.
- `state.yaml` — the materialised view, generated for a human to read.
- `baseline.json` — packages, enabled units, and hashes of `~/.config` as they
  were when this machine was born.
- `recipe-draft.json` — a persistent, non-secret recipe identity for an agent
  that is being developed before it has been installed from a recipe.
- `blobs/<sha256>` — anything that must travel as bytes, addressed by content.
- `recipe-install.json` — the distinct installed recipe id, resolved dependency
  versions, owned files and the last functional verification result.

Rules the tool enforces rather than suggests:

- **A `why` is required.** Without the rationale this is a diff, and a diff is
  exactly what could not be carried across a version.
- **Secrets are refused**, by key name and by value shape. An entry names the
  credential (`codex_login: ChatGPT account`) and a restore re-obtains it by
  logging in. A password in the journal is a password in every backup.
- **Drift means "changed since the baseline", not "differs from the image".**
  `oc-state check` compares the current inventory with the baseline, so a fresh
  agent reports nothing even though the image installs hundreds of packages. A
  different image id (a bake changed the system) retakes the baseline and
  journals why, instead of reporting the whole image as unrecorded.
- **Software discovery is broader than the old package-name list.** The
  inventory records pacman versions and repositories, user/system Flatpaks,
  global npm packages, and executable files under common home-local bin roots.
  `oc-state check --json` reports additions, removals and version changes. A
  discovered capability is evidence, not permission to share it.
- **Recording is two writers, one journal**: the agent through the `record_state`
  MCP tool, the service through `POST /api/v1/state` (mail, model, plugin
  toggles come from the UI, and the service is the only one that knows).

Shareable recipe exports are a separate, opt-in surface. `record_state` accepts
`shareable: true` only for entries safe to publish; it is false by default.
Archive recipes contain `recipe.json` and referenced content-addressed blobs,
never the private journal history, baseline inventory, unmarked personal state,
home volume, or credentials. A directory recipe is the operational form: its
version-2 `recipe.json` contains exact pacman name/version pairs, and each
configuration, skill, integration or artifact file has a source path, a
home-scoped target and a sha256. Its `verify` commands run inside the guest.

The directory workflow creates a guest from the existing provisioned base when
needed, then installs and verifies the recipe without a golden-image rebuild:

```
./fauxmarchy verify ./recipes/demo                 # integrity only; never creates an agent
./fauxmarchy install ./recipes/demo [agent-name]   # create or owned update, then verify in guest
./fauxmarchy verify ./recipes/demo agent-name      # integrity + installed functionality

./fauxmarchy recipe init agent ./recipes/demo      # export an installed v2 recipe directory
./fauxmarchy recipe export agent ./recipes/demo    # export/refresh a v2 recipe directory
```

An agent that was created without a recipe can be made shareable later. After
installing software or changing the agent, inspect `oc-state check --json`, then
select only what should travel:

```
oc-state recipe discover --json
oc-state recipe select-software --manager pacman --name ripgrep \
  --why "the shared agent uses ripgrep for repository search"
oc-state recipe select-file --kind skills --target '~/.agents/skills/reviewer/SKILL.md' \
  --why "the reviewer skill is part of the shared workflow"
oc-state recipe select-file --kind configuration --target '~/.config/agent/preferences.toml' \
  --why "these preferences are safe defaults for every copy"
```

The first operational export creates a persistent recipe identity when the
agent has no installed recipe. `recipe init` names that draft from the agent
name. The resulting `recipe.json` contains selected dependencies and files,
plus unresolved requirements for selected capabilities that cannot be
reconstructed automatically. Discovery remains a private guest report: an
unselected package, path or home-volume executable is not copied into the
shared manifest. A deliberately selected home-local binary without a source
or installer is therefore reported for manual reconstruction, while a
selected file is still copied by digest into the recipe. `recipe select-file`
refuses credential-shaped paths such as harness auth files and key material.

Refreshing an installed recipe reconciles its existing capabilities with new
selections. It refreshes dependency versions from the current inventory,
retains applicable verification commands, and honors journalled deliberate
software removals instead of resurrecting removed dependencies. User-scoped
Flatpaks and home-scoped npm packages are reconstructed without system
privilege; when npm uses a home-local global prefix, that prefix is retained
as a home-relative recipe dependency field.

For example, a directory contains `recipe.json` plus only the files named by
its manifest under `configuration/`, `skills/`, `integrations/` and
`artifacts/`. A cloned repository may retain `.git` and ordinary repository
metadata; those files are ignored and never packaged. Credential-shaped
manifest values and payloads are rejected.
Updates own only the files recorded in `recipe-install.json`; an existing
personal file or a different recipe's file is never overwritten. An existing
same-name agent without the requested recipe identity is not updated implicitly.
Functional verification failure rolls file changes back before the install is
reported as failed.

The original v1 archive lifecycle remains available for explicit shareable state
when the destination ends in `.tar.zst`:

```
./fauxmarchy recipe init agent shared.recipe.tar.zst
./fauxmarchy recipe install fresh-agent shared.recipe.tar.zst
./fauxmarchy recipe update lived-in-agent shared.recipe.tar.zst
./fauxmarchy recipe export agent shared.recipe.tar.zst
./fauxmarchy recipe verify shared.recipe.tar.zst
./fauxmarchy recipe diff agent shared.recipe.tar.zst
```

`install` is safe to repeat for the same recipe and refuses to overwrite
unmarked personal state; `update` preserves that state while reconciling entries
owned by the recipe. Archive staging is locked and same-filesystem so interrupted
or concurrent imports do not expose a partial manifest. Journal writers wait for
the same lock, so concurrent records remain append-only rather than losing one
another. Archive `recipe verify` reports integrity; `verify` with an agent name
may load the existing guest, runs the manifest's functional checks there, and
leaves it loaded. `recipe apply` likewise loads an initially stopped target
before confirmation so its actual changes are known; if comparison cannot be
established it refuses to continue. It never creates an agent.

The obligation lives in the shared system prompt, which the Codex harness writes
into `~/.codex/AGENTS.md` — so it travels with the turn rather than depending on
the agent remembering a file. `state_check` is the tool that distrusts all of
that: it reports what changed and was not written down.

**And the machine says so itself.** Every launch appends one line to the
instructions when the manifest is behind the machine — `state/drift.js`, computed
per turn, silent when there is nothing to say. That is what closes the loop: the
prompt asks the agent to record, and the line names what it failed to record.

Two rules that came from getting them wrong:

- **The image identity is written by the bake** (`/etc/open-computer/image`), never
  derived from the app bundle. Hashing the bundle meant every service deploy
  silently retook the baseline and erased the drift.
- **`check` never retakes a stale baseline.** Retaking inside a report always
  yields "no drift". A stale baseline is reported as stale; `baseline` or a bake
  retakes it.

The manifest can now travel without copying the home volume. The host-side
commands stream a zstd-compressed archive through SSH:

```
./fauxmarchy state export agent > agent.state.tar.zst
./fauxmarchy state check agent
./fauxmarchy state import fresh-agent < agent.state.tar.zst
```

The archive contains `journal.jsonl`, its generated `state.yaml`, the source
`baseline.json`, and content-addressed `blobs/`. It never contains the home
volume, host authentication, guest-injected credentials, or arbitrary files.
Import is deliberately limited to a fresh or baseline-only state directory; it
refuses to replace recorded changes or existing artifacts. Version-1 archive
recipes materialise declarations and blobs. Version-2 directory recipes also
apply their declared files, resolve exact dependencies, and run functional
checks in the guest.

## Credentials that must outlive the disk they would otherwise live on

The AgentMail key is the case that taught this. It was provisioned into
`/etc/fauxmarchy/agentmail.key`, which is on the system disk — so a rebake deleted
it, and the inbox watcher went quiet for exactly as long as nobody was looking.

It is now injected at `up`, from the host, into tmpfs:

```
host: ~/.agentmail.key            (or FAUXMARCHY_AGENTMAIL_KEY)
  └── fauxmarchy load <agent> ──stdin, sudo install──> /run/fauxmarchy/agentmail.key
                                                        0440 root:omarchy
```

Three properties, and the third is the one that made this worth the machinery:

- A rebake, a lost system disk or a `destroy`/`create` round-trip cannot take it,
  because rebuild-survival is a property of the start path, not of file layout.
- No copy of the home volume, no archive and no image contains it — the tempting
  alternative, a directory on `/home`, would ride along in every backup.
- At rest in the guest it does not exist. `/run` is tmpfs and goes away with the
  machine, so there is nothing on a disk to read afterwards.

`fauxmarchy load` prints one line and skips injection when the host has no key,
and refuses a file that is not one line of printable text — a console transcript
pasted instead of a key otherwise fails as "invalid key" with no hint. Both
readers (`extensions/mail-client.js` and the plugin's `poll.py`) try `/run` first
and `/etc` second, so a guest that has not been restarted since the change keeps
working.

## The home volume

An agent has two disks. The system disk is a thin overlay on the golden image:
`/usr`, `/etc`, `/var` — ours, rebuilt by every bake, version-locked. The home
disk (`agents/<agent>/home.qcow2`, ext4, label `oc-home`) is mounted at `/home`
and holds everything the agent authenticated into and everything it wrote.

The point is what a rebake costs. Before the split, rebuilding the image threw
away the whole guest, so a bake meant a Codex login and a reinstall. Now the
system disk can be replaced underneath a volume that never moves.

How it is wired, and why in this order:

- `qemu-img create` makes a disk with no filesystem, and a guest that formats
  "whatever second disk it finds" is a guest that can format the wrong thing. So
  the volume is built on the host: sparse raw file → `mkfs.ext4 -F -L oc-home` →
  `qemu-img convert` to qcow2 (`qemuImgCreateHome` in `cli/src/vm.ts`).
- The guest finds the volume **by label**, never by device path, in
  `/usr/local/bin/oc-home-init`, run by `oc-home.service` with
  `Before=systemd-user-sessions.service`. Mounting after the session starts shows
  the session an empty skeleton and then swaps the ground under it.
- First use copies the existing `/home` onto the volume with
  `rsync -aHAX --numeric-ids` and writes `.oc-home-ready`. That one branch covers
  both cases: a fresh agent (the image's skeleton) and an existing agent being
  migrated (its real files). A failed copy leaves `/home` on the system disk and
  says so rather than half-swapping it.
- No volume attached → the unit exits 0 and nothing changes. That is what the
  base image does during a bake, and what every agent created before the split
  does.

`destroy` refuses to delete a volume silently: `--keep-home <path>` copies it
out, `--force` deletes it, and neither is implied by "remove the disks".

## Sessions are sessions

One agent had one conversation, and it was whatever happened last. Sessions are
now records: a name, a harness, a preview, and a **per-harness resume map**, in
`~/.local/state/open-computer/sessions-<agent>.json`, with one transcript each.

Three rules that are easy to get wrong and expensive to retrofit:

- **The session owns the thread.** `resume.codex` belongs to the session record,
  not to the workspace. Detaching a turn moves that id to the session it now
  belongs to; the session you came from starts a fresh thread next turn. Two
  sessions cannot share one thread — that interleaves two histories.
- **Boot adopts nothing.** A restart yields a fresh unnamed session and leaves the
  list intact. Auto-adopting is how "which conversation am I in?" became
  unanswerable.
- **A turn holds the desktop.** Only one turn runs at a time; a prompt typed in
  another session while a detached turn works returns `202 queued` and starts when
  that turn ends. Detaching keeps the work, it does not buy parallelism.

`DELETE /api/v1/sessions/:id` really deletes: record, transcript, resume entry.
What the agent built stays, and the confirm says so.

Flushing the delta buffer belongs to this work: Codex answers "ok" with no terminal
punctuation, and the hypervisor only flushed on `[.!?\n]` or `message_end`, which
Codex never sends. One-word answers were invisible and absent from transcripts.
`flushTextBuffer()` now runs at end-of-message and on process close.

## Harnesses (Omarchy's native wiring)

Omarchy already wires two dozen agent CLIs, so the guest should use that wiring
instead of hand-rolling flags per harness:

```
omarchy default agent <name>        picks the harness, installs it on first pick
omarchy agent prompt --inline "<t>" runs the default harness, auto-approving,
                                     without opening a terminal window
~/.agents/AGENTS.md                 one instruction file, linked into every
                                     harness's own global file
~/.agents/skills                    shared skills, linked into each harness
omarchy agent account use <acct>    per-provider account routing
```

The launcher table in `/usr/bin/omarchy-agent` is the contract: it spells out the
auto-approve flag for each harness (`codex --approve-for-me`, `claude
--permission-mode auto`, `pi`, `hermes chat --yolo --tui --query=…`) and routes
`CLAUDE_CONFIG_DIR`/`CODEX_HOME` to the selected subscription.

So the session adapter shells out to `omarchy agent prompt --inline`, and the
harness choice becomes `omarchy default agent` — no per-harness argv builder in
this repo for the harnesses Omarchy covers.

Two exceptions matter here:

- **Hermes is a desktop app on Omarchy.** `omarchy default agent hermes` runs
  `omarchy-install-hermes-cli`, which installs Hermes Desktop and the runtime
  checkout it provides — right for a laptop, wrong for a sandbox image. Use the
  runtime checkout only, and drive it directly: `hermes chat --format
  stream-json -q "<task>"` gives newline-delimited JSON events, which the TUI
  path does not.
- **A harness whose prompt needs a structured stream** (rather than a seeded TUI)
  gets its own adapter. `--format stream-json`/`--output-format json` is the test.

`omarchy default agent` also persists in Omarchy's own state, so the harness can
be switched at runtime from the CLI without rebuilding the image.

The Hermes path is verified end to end in a guest: `omarchy-install-hermes-cli`
completes, the browser login authenticates against the account, and a prompt run
produces a real answer. Installing is the part to watch — it wants a display and
network, so it belongs in a session where the desktop is up.

### How this repo wires it

```
./fauxmarchy create <name> --harness native|pi|hermes|codex
./fauxmarchy harness <name>            # show the current harness
./fauxmarchy harness <name> hermes --restart
```

The choice is recorded in `agents/<name>/agent.json` and written as
`AGENT_HARNESS=` in the agent's `.env`. The CLI copies that file into the guest
as `~/agent.env`, and the unit loads it with `EnvironmentFile=-` (optional, so an
agent without one still boots on pi). Switching a running agent therefore means
copying the file and restarting — which `harness` does; without `--restart` it
reports that a restart is pending. Nothing about the harness is baked into the
image.

```
services/interface-service/harnesses/pi.js       long-lived RPC, argv built in pi/process.js
services/interface-service/harnesses/hermes.js   hermes chat --format stream-json -q
services/interface-service/harnesses/omarchy.js  omarchy agent prompt --inline "<task>"
```

pi stays the default and keeps its RPC session; the other two run one process per
turn and are translated into the same events the hypervisor already consumes
(`message_start`, `message_update` text deltas, `tool_execution_start/end`,
`message_end`). A follow-up prompt resumes the harness session by id instead of
writing to a stdin.

### Orchestration follows the harness

`subagent-run.js`, `delegation.js` and `planning.js` call `launchAgentProcess`
like the main session does, so children run on whatever `AGENT_HARNESS` names —
a prompt does not silently mix harnesses. pi stays the reference implementation:
it is the only one with a long-lived session and mid-step steering, and the
subagent flow is designed around both.

Adapters declare what callers may rely on, so the orchestration can degrade
instead of assuming:

```js
pi      { persistent: true,  steer: true,  tools: "extensions" }
hermes  { persistent: false, steer: false, tools: "mcp" }
omarchy { persistent: false, steer: false, tools: "launcher" }
```

### Tools for non-pi harnesses

pi loads `services/extensions/*.ts` through its own extension API. That API is
one method — `registerTool` — so the same files are collected and served over
MCP:

```
services/interface-service/mcp/server.ts  →  /opt/open-computer/mcp-server.cjs
```

`services/build.sh` bundles it; provisioning registers it once
(`hermes mcp add open-computer --command node --args /opt/open-computer/mcp-server.cjs`).
28 tools cross the bridge — the desktop, browser and deliverable surface — with
no second implementation of any of them.




## License

AGPL-3.0, inherited from upstream. Changes here are under the same terms.
