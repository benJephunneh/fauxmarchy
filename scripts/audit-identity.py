#!/usr/bin/env python3
"""Read-only inventory of upstream identity in tracked files and paths."""
import pathlib
import re
import subprocess
import sys

root = pathlib.Path(__file__).resolve().parents[1]
pattern = re.compile(r"anything[\s_.-]*llm|open[\s_.-]*computer|mintplex(?:[\s_.-]*labs)?", re.I)
removed = (
    "assets/OPEN_COMPUTER.png",
    "master/setup/favicons/anythingllm.png",
    "services/public/anythingllm-wordmark.png",
    "open-computer.cmd",
    "scripts/bundle-base-image.ps1",
    "scripts/bundle-base-image.sh",
    "scripts/fetch-base-image.ps1",
    "scripts/fetch-base-image.sh",
    "scripts/fetch-debian-iso.ps1",
    "scripts/fetch-debian-iso.sh",
)
removed_names = {pathlib.PurePosixPath(p).name.lower() for p in removed}
exceptions = {"docs/identity.md", "scripts/audit-identity.py"}
paths = subprocess.check_output(["git", "ls-files", "-z"], cwd=root).decode().split("\0")
problems = []
scanned = binary = matches = 0
for name in filter(None, paths):
    path = root / name
    if name in removed:
        problems.append(f"obsolete tracked artifact: {name}")
    if pattern.search(name):
        print(f"IDENTITY path {name}")
    if path.is_symlink():
        content = str(path.readlink())
    elif path.is_file():
        data = path.read_bytes()
        if b"\0" in data:
            binary += 1
            continue
        try:
            content = data.decode("utf-8")
        except UnicodeDecodeError:
            binary += 1
            continue
    else:
        continue
    scanned += 1
    for number, line in enumerate(content.splitlines(), 1):
        found = sorted(set(m.group(0) for m in pattern.finditer(line)), key=str.lower)
        if found:
            matches += len(found)
            print(f"IDENTITY {name}:{number} [{', '.join(found)}]")
        if name not in exceptions and any(old in line.lower() for old in removed_names):
            problems.append(f"removed artifact referenced: {name}:{number}")
print(f"IDENTITY SUMMARY: {scanned} text/symlink files, {binary} binary files, {matches} text matches")
for problem in problems:
    print(f"ERROR: {problem}", file=sys.stderr)
sys.exit(bool(problems))
