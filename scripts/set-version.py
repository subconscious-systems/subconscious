#!/usr/bin/env python3
"""Set the release version in every version-bearing file.

Usage:
    python3 scripts/set-version.py X.Y.Z

Deterministic and stdlib-only: no npm, no network, no node_modules. Touches
exactly:

    package.json         version
    package-lock.json    version and packages[""].version

npm writes both files as two-space JSON with a trailing newline, so a JSON
round trip changes only the version lines.
"""

from __future__ import annotations

import json
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
PACKAGE = ROOT / "package.json"
LOCK = ROOT / "package-lock.json"

VERSION_RE = re.compile(r"^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$")


def load(path: Path) -> dict:
    return json.loads(path.read_text())


def write(path: Path, data: dict) -> None:
    path.write_text(json.dumps(data, indent=2, ensure_ascii=False) + "\n")


def versions() -> tuple[str | None, str | None, str | None]:
    pkg = load(PACKAGE)
    lock = load(LOCK)
    root = lock.get("packages", {}).get("", {})
    return pkg.get("version"), lock.get("version"), root.get("version")


def main() -> None:
    if len(sys.argv) != 2:
        sys.exit(f"usage: {sys.argv[0]} X.Y.Z")
    new = sys.argv[1]
    if not VERSION_RE.fullmatch(new):
        sys.exit(f"release: {new!r} is not X.Y.Z")

    if versions() == (new, new, new):
        print(f"release: already at {new}")
        return

    pkg = load(PACKAGE)
    if "version" not in pkg:
        sys.exit("release: package.json has no version field")
    pkg["version"] = new
    write(PACKAGE, pkg)

    lock = load(LOCK)
    root = lock.get("packages", {}).get("")
    if "version" not in lock or root is None or "version" not in root:
        sys.exit("release: package-lock.json is missing a version field")
    lock["version"] = new
    root["version"] = new
    write(LOCK, lock)

    if versions() != (new, new, new):
        sys.exit(f"release: version files carry {versions()}, expected {new}")
    print(f"release: version files set to {new}")


if __name__ == "__main__":
    main()
