#!/usr/bin/env python3
"""Window operations for a Hyprland desktop, via hyprctl.

Replaces the X11 tools the Debian image used (wmctrl, xdotool). Prints JSON so
the service can parse it.

Usage:
  a11y-window.py list                  # every mapped toplevel
  a11y-window.py focus    <app>        # raise and focus the best match
  a11y-window.py geometry <app>        # "x,y wxh" for grim -g
  a11y-window.py active                # the focused toplevel
"""
import json
import os
import subprocess
import sys


def _runtime_dir():
    return os.environ.get("XDG_RUNTIME_DIR") or f"/run/user/{os.getuid()}"


def _env():
    env = dict(os.environ)
    env.setdefault("XDG_RUNTIME_DIR", _runtime_dir())
    env.setdefault("WAYLAND_DISPLAY", "wayland-1")
    if not env.get("HYPRLAND_INSTANCE_SIGNATURE"):
        base = os.path.join(env["XDG_RUNTIME_DIR"], "hypr")
        try:
            sigs = sorted(os.listdir(base))
        except OSError:
            sigs = []
        if sigs:
            env["HYPRLAND_INSTANCE_SIGNATURE"] = sigs[0]
    return env


def _hyprctl(*args, json_out=True):
    cmd = ["hyprctl", *args]
    if json_out:
        cmd.append("-j")
    r = subprocess.run(cmd, capture_output=True, text=True, timeout=8, env=_env())
    if r.returncode != 0:
        raise RuntimeError((r.stderr or r.stdout or "hyprctl failed").strip())
    if not json_out:
        return r.stdout
    return json.loads(r.stdout or "null")


def _norm(s):
    return (s or "").lower().replace(" ", "").replace("-", "").replace("_", "")


def clients():
    raw = _hyprctl("clients")
    out = []
    for c in raw or []:
        if not c.get("mapped", True):
            continue
        out.append({
            "address": c.get("address"),
            "class": c.get("class") or "",
            "title": c.get("title") or "",
            "initial_class": c.get("initialClass") or "",
            "pid": c.get("pid"),
            "x": (c.get("at") or [0, 0])[0],
            "y": (c.get("at") or [0, 0])[1],
            "w": (c.get("size") or [0, 0])[0],
            "h": (c.get("size") or [0, 0])[1],
            "focus_order": c.get("focusHistoryID", 999),
            "workspace": (c.get("workspace") or {}).get("id"),
        })
    # Most recently focused first: focusHistoryID 0 is the current window.
    out.sort(key=lambda c: c["focus_order"])
    return out


def find(app):
    """Best match for an app name: class, initial class, then title."""
    target = _norm(app)
    if not target:
        return None
    best = None
    for score_field in ("class", "initial_class", "title"):
        for c in clients():
            if target in _norm(c[score_field]):
                best = c
                break
        if best:
            return best
    return None


def do_list():
    cs = clients()
    return {"ok": True, "count": len(cs), "windows": cs}


def do_focus(app):
    c = find(app)
    if not c:
        return {"error": f"Window '{app}' not found", "available": [x["class"] or x["title"] for x in clients()]}
    # Hyprland 0.56 exposes Lua dispatchers; the quoted form is the one the
    # hl.dsp API accepts from hyprctl.
    out = _hyprctl(
        "dispatch",
        f'hl.dsp.focus({{ window = "address:{c["address"]}" }})',
        json_out=False,
    )
    return {"ok": True, "address": c["address"], "class": c["class"], "title": c["title"], "dispatch": out.strip()}


def do_geometry(app):
    c = find(app)
    if not c:
        return {"error": f"Window '{app}' not found"}
    return {
        "ok": True,
        "geometry": f"{c['x']},{c['y']} {c['w']}x{c['h']}",
        "x": c["x"], "y": c["y"], "w": c["w"], "h": c["h"],
        "address": c["address"], "class": c["class"], "title": c["title"],
    }


def do_active():
    c = _hyprctl("activewindow")
    if not c:
        return {"ok": True, "active": None}
    return {"ok": True, "active": {"address": c.get("address"), "class": c.get("class"), "title": c.get("title")}}


def main():
    if len(sys.argv) < 2:
        print(json.dumps({"error": "Usage: a11y-window.py <list|focus|geometry|active> [app]"}))
        sys.exit(1)
    cmd = sys.argv[1]
    try:
        if cmd == "list":
            result = do_list()
        elif cmd == "active":
            result = do_active()
        elif cmd in ("focus", "geometry"):
            if len(sys.argv) < 3:
                print(json.dumps({"error": f"Usage: a11y-window.py {cmd} <app>"}))
                sys.exit(1)
            result = do_focus(sys.argv[2]) if cmd == "focus" else do_geometry(sys.argv[2])
        else:
            result = {"error": f"Unknown command: {cmd}. Use: list, focus, geometry, active"}
    except Exception as e:
        result = {"error": str(e)}
    print(json.dumps(result, ensure_ascii=False))


if __name__ == "__main__":
    main()
