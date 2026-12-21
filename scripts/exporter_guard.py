#!/usr/bin/env python3
"""Process/prefix guard for Wine MT5 exporter wrappers.

Default policy: never interrupt a terminal64.exe already running in the selected
Wine prefix. An explicit operator override (``--allow-stop`` from
``EXPORTER_ALLOW_STOP_TERMINAL=1``) is required. Unreadable or ambiguous process
metadata fails closed. Cleanup only touches terminal64 processes in the exact
prefix, with a run-unique marker and after the run start time, excluding PIDs
observed before the run.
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


def _read_bytes(path: Path) -> tuple[bytes | None, str | None]:
    try:
        return path.read_bytes(), None
    except FileNotFoundError:
        return None, "missing"
    except PermissionError:
        return None, "permission"
    except OSError as exc:
        return None, str(exc)


def _same_user(pid_dir: Path) -> bool:
    try:
        return pid_dir.stat().st_uid == os.getuid()
    except OSError:
        return True


def _prefix_from_env(raw: bytes | None) -> Path | None:
    if raw is None:
        return None
    for item in raw.split(b"\x00"):
        if item.startswith(b"WINEPREFIX="):
            value = item.split(b"=", 1)[1].decode("utf-8", "replace")
            if value:
                return Path(value).expanduser().resolve()
    return None


def _starttime_ticks(pid_dir: Path) -> tuple[int | None, str | None]:
    raw, err = _read_bytes(pid_dir / "stat")
    if raw is None:
        return None, err or "unreadable"
    text = raw.decode("utf-8", "replace")
    rparen = text.rfind(")")
    if rparen < 0:
        return None, "malformed"
    rest = text[rparen + 2 :].split()
    if len(rest) <= 19:
        return None, "malformed"
    try:
        return int(rest[19]), None
    except ValueError:
        return None, "malformed"


def scan_prefix(
    prefix: str | Path,
    *,
    proc_root: Path | None = None,
    marker: str | None = None,
) -> dict[str, list[dict[str, Any]]]:
    """Scan for terminal64.exe processes in prefix plus uncertain identities."""
    root = proc_root or _proc_root()
    want = Path(prefix).expanduser().resolve()
    terminals: list[dict[str, Any]] = []
    uncertain: list[dict[str, Any]] = []
    if not root.is_dir():
        return {"terminals": terminals, "uncertain": uncertain}
    self_pid = os.getpid()
    for pid_dir in root.iterdir():
        if not pid_dir.name.isdigit():
            continue
        pid = int(pid_dir.name)
        if pid == self_pid:
            continue
        cmd_raw, cmd_err = _read_bytes(pid_dir / "cmdline")
        if cmd_raw is None:
            if _same_user(pid_dir):
                uncertain.append({"pid": pid, "reason": f"cmdline_{cmd_err or 'unreadable'}"})
            continue
        cmd = cmd_raw.replace(b"\x00", b" ").decode("utf-8", "replace").strip()
        if "terminal64.exe" not in cmd.lower():
            continue
        if marker and marker.lower() not in cmd.lower():
            continue
        env_raw, env_err = _read_bytes(pid_dir / "environ")
        if env_raw is None:
            uncertain.append({"pid": pid, "reason": f"environ_{env_err or 'unreadable'}"})
            continue
        proc_prefix = _prefix_from_env(env_raw)
        if proc_prefix is None:
            uncertain.append({"pid": pid, "reason": "missing_WINEPREFIX"})
            continue
        if proc_prefix != want:
            continue
        starttime, stat_err = _starttime_ticks(pid_dir)
        if starttime is None:
            uncertain.append({"pid": pid, "reason": f"stat_{stat_err or 'unreadable'}"})
            continue
        terminals.append({"pid": pid, "starttime": starttime, "cmd": cmd})
    terminals.sort(key=lambda item: item["pid"])
    uncertain.sort(key=lambda item: item["pid"])
    return {"terminals": terminals, "uncertain": uncertain}


def list_prefix_terminals(
    prefix: str | Path,
    *,
    proc_root: Path | None = None,
    marker: str | None = None,
) -> list[dict[str, Any]]:
    """Return confirmed terminal64.exe processes in the exact prefix."""
    return scan_prefix(prefix, proc_root=proc_root, marker=marker)["terminals"]


def _still_same(entry: dict[str, Any], prefix: Path) -> bool:
    current = list_prefix_terminals(prefix)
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


def _fmt_uncertain(entries: list[dict[str, Any]]) -> str:
    return ",".join(f"{e['pid']}:{e['reason']}" for e in entries)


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
    p_clean.add_argument("--min-starttime", type=int, default=None)
    p_clean.add_argument("--grace", type=float, default=2.0)

    args = parser.parse_args(argv)
    prefix = Path(args.prefix).expanduser().resolve()

    if args.command == "pids":
        scan = scan_prefix(prefix, marker=args.marker)
        if scan["uncertain"]:
            print(
                "refusing: uncertain terminal process identity: "
                + _fmt_uncertain(scan["uncertain"]),
                file=sys.stderr,
            )
            return 4
        print(_fmt_entries(scan["terminals"]))
        return 0

    if args.command == "check":
        scan = scan_prefix(prefix)
        if scan["uncertain"]:
            print(
                "refusing: uncertain terminal process identity: "
                + _fmt_uncertain(scan["uncertain"]),
                file=sys.stderr,
            )
            return 4
        entries = scan["terminals"]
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
        scan = scan_prefix(prefix, marker=args.marker)
        if scan["uncertain"]:
            print(
                "cleanup_failed: uncertain terminal process identity: "
                + _fmt_uncertain(scan["uncertain"]),
                file=sys.stderr,
            )
            return 4
        excluded = _parse_exclude(args.exclude)
        entries = []
        for entry in scan["terminals"]:
            if entry["pid"] in excluded:
                continue
            if args.min_starttime is not None and (
                entry["starttime"] is None or entry["starttime"] < args.min_starttime
            ):
                continue
            entries.append(entry)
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
