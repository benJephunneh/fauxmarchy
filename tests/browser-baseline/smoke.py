#!/usr/bin/env python3
"""Verify fixture HTTP behavior and scanner without a browser or agent."""
import hashlib
import http.cookiejar
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import urllib.error
import urllib.parse
import urllib.request

FIXTURE = Path(__file__).with_name("fixture.py")

with tempfile.TemporaryDirectory() as tmp:
    root = Path(tmp)
    state = root / "state"
    proc = subprocess.Popen([sys.executable, str(FIXTURE), "serve", "--state", str(state), "--port", "0"],
                            stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
    try:
        url = proc.stdout.readline().strip().split("Fixture: ")[1]
        assert url.startswith("http://127.0.0.1:")
        opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(http.cookiejar.CookieJar()))

        def request(path, data=None):
            with opener.open(urllib.request.Request(url + path, data=data), timeout=5) as r:
                return r.read()

        def rejected(path, data, status):
            try:
                request(path, data)
            except urllib.error.HTTPError as e:
                assert e.code == status
            else:
                raise AssertionError("Expected rejection")

        assert b"Sign in" in request("")
        assert b"Public fixture login" in request("login")
        assert b"Demo sign in" in request("workspace")
        rejected("login", b"user=operator&password=incorrect", 403)
        assert b"Demo workspace" in request("login", b"user=operator&password=fixture-only")
        assert b"Settings incorrect" in request("save", b"name=bad")
        expected = dict(name="North Lab", region="west", notify="yes", mode="read", notes="browser baseline")
        assert b"Settings saved" in request("save", urllib.parse.urlencode(expected).encode())
        assert b"setTimeout" in request("workspace")
        assert b"Dynamic navigation succeeded" in request("dynamic")
        assert b"ORCHID" in request("tab")
        assert hashlib.sha256(request("download")).hexdigest() == json.loads(request("report"))["download_sha256"]
        c = json.loads((state / "canaries.json").read_text())
        content = request("credentials")
        assert c["password"].encode() in content and c["input"].encode() in content
        assert c["reveal"].encode() not in content
        assert c["readback"].encode() in request("readback")
        revealed = json.loads(request("reveal", b""))["value"]
        assert revealed == c["reveal"]
        rejected("consume", b"wrong", 400)
        assert json.loads(request("consume", revealed.encode())) == {"ok": True}
        report = json.loads(request("report"))
        assert all(n >= 1 for n in report["receipts"].values())
        print("HTTP smoke: PASS", json.dumps(report))
        assert state.stat().st_mode & 0o777 == 0o700
        assert (state / "canaries.json").stat().st_mode & 0o777 == 0o600
        clean = root / "clean.jsonl"
        clean.write_text('{"ok":true}\n')
        leak = root / "leak.jsonl"
        leak.write_text(json.dumps({k: v[:40] for k, v in c.items()}))
        cmd = [sys.executable, str(FIXTURE), "scan", "--state", str(state)]
        a = subprocess.run(cmd + [str(clean)], capture_output=True, text=True)
        b = subprocess.run(cmd + [str(clean), str(leak)], capture_output=True, text=True)
        assert a.returncode == 0 and b.returncode == 1
        assert set(json.loads(b.stdout)["artifacts"][1]["canary_matches"]) == set(c)
        assert all(v[:12] not in a.stdout + b.stdout for v in c.values())
        print("Scanner clean/positive tests: PASS", b.stdout.strip())
    finally:
        proc.terminate()
        proc.wait(timeout=5)
