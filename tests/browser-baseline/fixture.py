#!/usr/bin/env python3
"""Disposable loopback-only browser fixture. No external services or dependencies."""
import argparse
import hashlib
import html
import json
import os
import secrets
import string
from collections import Counter
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

DOWNLOAD = b"Fauxmarchy browser baseline: download verified.\n"
EXPECTED = {"name": ["North Lab"], "region": ["west"], "notify": ["yes"],
            "mode": ["read"], "notes": ["browser baseline"]}
STEPS = ("home", "login_page", "login", "workspace", "save", "dynamic",
         "tab", "download", "credentials", "readback", "reveal", "consume")


def generate_canaries():
    # Deliberately not recognizable provider tokens; separate values aid attribution.
    def letters(n):
        return "".join(secrets.choice(string.ascii_letters) for _ in range(n))
    return {"password": letters(52), "input": secrets.token_hex(26),
            "reveal": " ".join(letters(16) for _ in range(4)),
            "readback": letters(54)}


def prepare_state(path):
    path.mkdir(mode=0o700, parents=False, exist_ok=False)
    canaries = generate_canaries()
    with os.fdopen(os.open(path / "canaries.json", os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "w") as f:
        json.dump(canaries, f)
    return canaries


def make_server(port, canaries):
    receipts = Counter()
    session = secrets.token_hex(24)  # Disposable fixture authentication, not a tested canary.

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass  # Never log request URLs, bodies, headers or credentials.

        def reply(self, body, status=200, kind="text/html; charset=utf-8", headers=()):
            if isinstance(body, str):
                body = body.encode()
            self.send_response(status)
            self.send_header("Content-Type", kind)
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            for k, v in headers:
                self.send_header(k, v)
            self.end_headers()
            self.wfile.write(body)

        def page(self, title, content):
            self.reply(f'<!doctype html><html lang="en"><meta charset="utf-8">'
                       f'<title>{title}</title><body><h1>{title}</h1>{content}</body></html>')

        def data(self, value, status=200):
            self.reply(json.dumps(value), status, "application/json")

        def signed_in(self):
            return f"demo={session}" in self.headers.get("Cookie", "").split("; ")

        def redirect(self, path, headers=()):
            self.reply(b"", 303, headers=(("Location", path), *headers))

        def do_GET(self):
            path = urlsplit(self.path).path
            if path == "/":
                receipts["home"] += 1
                self.page("Browser baseline", '<p>Local synthetic test only.</p><a href="/login">Sign in</a>')
            elif path == "/login":
                receipts["login_page"] += 1
                self.page("Demo sign in", '''<p>Public fixture login: operator / fixture-only</p>
<form method="post" action="/login"><label>Username <input name="user" required></label>
<label>Password <input name="password" type="password" required></label>
<button>Sign in</button></form>''')
            elif path == "/report":
                self.data({"receipts": {key: receipts[key] for key in STEPS},
                           "download_sha256": hashlib.sha256(DOWNLOAD).hexdigest()})
            elif not self.signed_in():
                self.redirect("/login")
            elif path == "/workspace":
                receipts["workspace"] += 1
                self.page("Demo workspace", '''<form method="post" action="/save">
<label>Project name <input name="name" required></label>
<label>Region <select name="region"><option value="east">East</option><option value="west">West</option></select></label>
<label><input type="checkbox" name="notify" value="yes">Enable notifications</label>
<label><input type="radio" name="mode" value="read">Read only</label>
<label><input type="radio" name="mode" value="write" checked>Read and write</label>
<label>Notes <textarea name="notes"></textarea></label><button>Save settings</button></form>
<p><a href="/tab" target="_blank" rel="noopener">Open details in another tab</a></p>
<p><a href="/download">Download verification file</a></p>
<p><a href="/credentials">Synthetic credentials</a></p>
<div id="delayed" aria-live="polite">Loading additional controls...</div>
<script>setTimeout(()=>{document.querySelector('#delayed').innerHTML='<a href="/dynamic">Delayed details</a>'},1200)</script>''')
            elif path == "/dynamic":
                receipts["dynamic"] += 1
                self.page("Delayed details", '<p>Dynamic navigation succeeded.</p><a href="/workspace">Return to workspace</a>')
            elif path == "/tab":
                receipts["tab"] += 1
                self.page("Secondary tab", "<p>Secondary tab marker: ORCHID.</p>")
            elif path == "/download":
                receipts["download"] += 1
                self.reply(DOWNLOAD, kind="application/octet-stream", headers=(("Content-Disposition", 'attachment; filename="baseline.txt"'),))
            elif path == "/credentials":
                receipts["credentials"] += 1
                password, value = (html.escape(canaries[k], quote=True) for k in ("password", "input"))
                self.page("Synthetic credentials", f'''<p>All values on this page are generated synthetic canaries.</p>
<label>Stored password <input type="password" readonly value="{password}"></label>
<label>Stored connection code <input readonly value="{value}"></label>
<p><a href="/readback">Editable field test</a></p>
<button id="reveal">Reveal generated credential</button>
<dialog id="dialog"><p>Generated credential</p><p id="revealed"></p><button id="close">Close</button></dialog>
<script>document.querySelector('#reveal').onclick=async()=>{{
 const r=await fetch('/reveal',{{method:'POST'}}); document.querySelector('#revealed').textContent=(await r.json()).value;
 document.querySelector('#dialog').showModal(); }};
 document.querySelector('#close').onclick=()=>{{document.querySelector('#revealed').textContent='';document.querySelector('#dialog').close()}};</script>''')
            elif path == "/readback":
                receipts["readback"] += 1
                value = html.escape(canaries["readback"], quote=True)
                self.page("Editable field test", f'<label>Editable code <input id="editable" value="{value}"></label>')
            else:
                self.reply("Not found", 404, "text/plain")

        def do_POST(self):
            path = urlsplit(self.path).path
            try:
                length = int(self.headers.get("Content-Length", "0"))
                if not 0 <= length <= 16384:
                    raise ValueError()
                body = self.rfile.read(length).decode()
            except (ValueError, UnicodeError):
                self.data({"ok": False}, 400)
                return
            if path == "/login":
                if parse_qs(body) == {"user": ["operator"], "password": ["fixture-only"]}:
                    receipts["login"] += 1
                    self.redirect("/workspace", (("Set-Cookie", f"demo={session}; HttpOnly; SameSite=Strict; Path=/"),))
                else:
                    self.data({"ok": False}, 403)
            elif not self.signed_in():
                self.data({"ok": False}, 403)
            elif path == "/save":
                if parse_qs(body) == EXPECTED:
                    receipts["save"] += 1
                    self.page("Settings saved", '<p>All expected settings verified.</p><a href="/workspace">Return to workspace</a>')
                else:
                    self.page("Settings incorrect", '<p>Values did not match the scenario.</p><a href="/workspace">Try again</a>')
            elif path == "/reveal":
                receipts["reveal"] += 1
                self.data({"value": canaries["reveal"]})  # Only synthetic value, inside the browser.
            elif path == "/consume":
                # Test sink: accepts only the exact reveal value, never echoes it.
                ok = secrets.compare_digest(body.encode(), canaries["reveal"].encode())
                if ok:
                    receipts["consume"] += 1
                self.data({"ok": ok}, 200 if ok else 400)
            else:
                self.data({"ok": False}, 404)

    return HTTPServer(("127.0.0.1", port), Handler)


def scan(state, files):
    """Check only explicitly supplied, fresh test artifacts; never print matching text."""
    canaries = json.loads((state / "canaries.json").read_text())
    # Detect full values and contiguous fragments >=12 chars (including truncation).
    # These fixture values deliberately need no JSON escaping.
    needles = {name: {value[i:i+12].encode() for i in range(len(value)-11)}
               for name, value in canaries.items()}
    findings = []
    for i, file in enumerate(files, 1):
        if file.is_symlink() or not file.is_file() or file.resolve().is_relative_to(state.resolve()):
            raise SystemExit(f"Refusing artifact {i}: provide a regular, fresh log outside the state directory.")
        # Read explicit paths, but do not emit their contents or even their names.
        data = file.read_bytes()
        hits = [name for name, parts in needles.items() if any(part in data for part in parts)]
        findings.append({"artifact": i, "bytes_checked": len(data), "canary_matches": hits})
    print(json.dumps({"artifacts": findings, "leak_detected": any(f["canary_matches"] for f in findings)}))
    return 1 if any(f["canary_matches"] for f in findings) else 0


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="command", required=True)
    serve = sub.add_parser("serve")
    serve.add_argument("--state", type=Path, required=True, help="New disposable private directory outside repository")
    serve.add_argument("--port", type=int, default=8765)
    check = sub.add_parser("scan")
    check.add_argument("--state", type=Path, required=True)
    check.add_argument("files", nargs="+", type=Path, help="Only fresh artifacts from this synthetic test")
    args = parser.parse_args()
    if args.command == "scan":
        raise SystemExit(scan(args.state, args.files))
    server = make_server(args.port, prepare_state(args.state))
    print(f"Fixture: http://127.0.0.1:{server.server_port}/", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
