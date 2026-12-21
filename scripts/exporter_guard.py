#!/usr/bin/env python3
"""Process/prefix guard for Wine MT5 exporter wrappers.

Default policy: never interrupt a terminal64.exe already running in the selected
Wine prefix. An explicit operator override (``--allow-stop`` from
``EXPORTER_ALLOW_STOP_TERMINAL=1``) is required. Cleanup only touches terminal64
processes in the exact prefix, excluding PIDs observed before the run.
"""

from __future__ import annotations

import argparse
import os
import signal
import sys
import time
from pathlib import Path
from typing import Any


def _proc_root() -> Path:
    return Path(os.environ.get("MT5_EXPORTER_PROC_ROOT", "/proc"))


def _read_bytes(path: Path) -> bytes:
    try:
        return path.read_bytes()
    except (OSError, PermissionError):
        return b""


def _prefix_of(pid_dir: Path) -> Path | None:
    raw = _read_bytes(pid_dir / "environ")
    for item in raw.split(b"\x00"):
        if item.startswith(b"WINEPREFIX="):
            value = item.split(b"=", 1)[1].decode("utf-8", "replace")
            if value:
                return Path(value).expanduser().resolve()
    return None


def _starttime_ticks(pid_dir: Path) -> int | None:
    raw = _read_bytes(pid_dir / "stat").decode("utf-8", "replace")
    rparen = raw.rfind(")")
    if rparen < 0:
        return None
    rest = raw[rparen + 2 :].split()
    if len(rest) <= 19:
        return None
    try:
        return int(rest[19])
    except ValueError:
        return None


def list_prefix_terminals(
    prefix: str | Path,
    *,
    proc_root: Path | None = None,
    marker: str | None = None,
) -> list[dict[str, Any]]:
    """Return terminal64.exe processes whose exact WINEPREFIX matches prefix."""
    root = proc_root or _proc_root()
    want = Path(prefix).expanduser().resolve()
    found: list[dict[str, Any]] = []
    if not root.is_dir():
        return found
    self_pid = os.getpid()
    for pid_dir in root.iterdir():
        if not pid_dir.name.isdigit():
            continue
        pid = int(pid_dir.name)
        if pid == self_pid:
            continue
        cmd_raw = _read_bytes(pid_dir / "cmdline")
        if not cmd_raw:
            continue
        cmd = cmd_raw.replace(b"\x00", b" ").decode("utf-8", "replace").strip()
        if "terminal64.exe" not in cmd.lower():
            continue
        if marker and marker.lower() not in cmd.lower():
            continue
        proc_prefix = _prefix_of(pid_dir)
        if proc_prefix is None or proc_prefix != want:
            continue
        found.append(
            {
                "pid": pid,
                "starttime": _starttime_ticks(pid_dir),
                "cmd": cmd,
            }
        )
    found.sort(key=lambda item: item["pid"])
    return found


def _still_same(entry: dict[str, Any], prefix: Path) -> bool:
    current = list_prefix_terminals(prefix, marker=None)
    for item in current:
        if item["pid"] == entry["pid"] and item["starttime"] == entry["starttime"]:
            return True
    return False


def stop_terminals(entries: list[dict[str, Any]], prefix: Path, *, grace: float = 2.0) -> list[str]:
    errors: list[str] = []
    live: list[dict[str, Any]] = []
    for entry in entries:
        if not _still_same(entry, prefix):
            continue
        try:
            os.kill(int(entry["pid"]), signal.SIGTERM)
            live.append(entry)
            print(f"sent SIGTERM to pid={entry['pid']}")
        except ProcessLookupError:
            pass
        except OSError as exc:
            errors.append(f"pid={entry['pid']}:SIGTERM:{exc}")
    if live:
        deadline = time.monotonic() + grace
        while time.monotonic() < deadline:
            if not any(_still_same(entry, prefix) for entry in live):
                break
            time.sleep(0.05)
    for entry in live:
        if not _still_same(entry, prefix):
            continue
        try:
            os.kill(int(entry["pid"]), signal.SIGKILL)
            print(f"sent SIGKILL to pid={entry['pid']}")
        except ProcessLookupError:
            pass
        except OSError as exc:
            errors.append(f"pid={entry['pid']}:SIGKILL:{exc}")
    time.sleep(0.05)
    for entry in live:
        if _still_same(entry, prefix):
            errors.append(f"pid={entry['pid']}:still_running")
    return errors


def _parse_exclude(raw: str) -> set[int]:
    excluded: set[int] = set()
    for part in raw.split(","):
        part = part.strip()
        if part.isdigit():
            excluded.add(int(part))
    return excluded


def _fmt_entries(entries: list[dict[str, Any]]) -> str:
    return ",".join(f"{e['pid']}:{e['starttime']}" for e in entries)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="command", required=True)

    p_pids = sub.add_parser("pids")
    p_pids.add_argument("prefix")
    p_pids.add_argument("--marker", default=None)

    p_check = sub.add_parser("check")
    p_check.add_argument("prefix")
    p_check.add_argument("--allow-stop", action="store_true")
    p_check.add_argument("--grace", type=float, default=2.0)

    p_clean = sub.add_parser("cleanup")
    p_clean.add_argument("prefix")
    p_clean.add_argument("--exclude", default="")
    p_clean.add_argument("--marker", default=None)
    p_clean.add_argument("--grace", type=float, default=2.0)

    args = parser.parse_args(argv)
    prefix = Path(args.prefix).expanduser().resolve()

    if args.command == "pids":
        entries = list_prefix_terminals(prefix, marker=args.marker)
        print(_fmt_entries(entries))
        return 0

    if args.command == "check":
        entries = list_prefix_terminals(prefix)
        if not entries:
            print("no_running_terminals")
            return 0
        if not args.allow_stop:
            print(
                "refusing: terminal64.exe is running in this prefix: "
                + _fmt_entries(entries)
                + " (set EXPORTER_ALLOW_STOP_TERMINAL=1 only for a maintenance window)",
                file=sys.stderr,
            )
            return 2
        errors = stop_terminals(entries, prefix, grace=args.grace)
        if errors:
            print("stop_failed: " + "; ".join(errors), file=sys.stderr)
            return 3
        print("stopped: " + _fmt_entries(entries))
        return 0

    if args.command == "cleanup":
        excluded = _parse_exclude(args.exclude)
        entries = [
            e
            for e in list_prefix_terminals(prefix, marker=args.marker)
            if e["pid"] not in excluded
        ]
        if not entries:
            print("cleanup_none")
            return 0
        errors = stop_terminals(entries, prefix, grace=args.grace)
        if errors:
            print("cleanup_failed: " + "; ".join(errors), file=sys.stderr)
            return 3
        print("cleaned: " + _fmt_entries(entries))
        return 0

    return 1


if __name__ == "__main__":
    raise SystemExit(main())
