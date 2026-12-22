#!/usr/bin/env python3
"""Disable MetaTrader 5 event sounds across Wine prefixes.

MT5 stores Tools -> Options -> Events in ``Config/common.ini``. A terminal with
``[Events] Enable=1`` plays ``connect.wav`` / ``alert.wav`` / ``expert.wav`` on
connection changes, alerts, and EA trade events. This helper rewrites only the
``[Events]`` section, preserves every other setting, and keeps the UTF-16LE
encoding MT5 expects.

Usage:
    python3 scripts/disable_terminal_sounds.py --check
    python3 scripts/disable_terminal_sounds.py --apply
    python3 scripts/disable_terminal_sounds.py --apply --prefix ~/.mt5-ftmo

Exit codes: 0 when every inspected config is silent; 1 when --check finds sound
events enabled; 2 on usage/filesystem errors.
"""

from __future__ import annotations

import argparse
import re
import shutil
import sys
import time
from pathlib import Path

EVENTS_SECTION = """[Events]
Enable=0
Connect=connect.wav
ConnectEnable=0
Disconnect=disconnect.wav
DisconnectEnable=0
Email Notify=email.wav
Email NotifyEnable=0
Timeout=timeout.wav
TimeoutEnable=0
Ok=ok.wav
OkEnable=0
News=news.wav
NewsEnable=0
Expert Advisor=expert.wav
Expert AdvisorEnable=0
Alert=alert.wav
AlertEnable=0
Requote=alert.wav
RequoteEnable=0
Trailing Stop=stops.wav
Trailing StopEnable=0
Testing Finished=expert.wav
Testing FinishedEnable=0"""

SECTION_RE = re.compile(r"^\[(?P<name>[^\]]+)\]\s*$", re.IGNORECASE)
EVENTS_HEADER_RE = re.compile(r"^\[Events\]\s*$", re.IGNORECASE)
NOTIFICATION_HEADER_RE = re.compile(r"^\[Notification\]\s*$", re.IGNORECASE)
EVENT_FLAG_RE = re.compile(r"^(?P<key>.+?Enable)=(?P<value>.*)$", re.IGNORECASE)


def decode_common_ini(raw: bytes) -> tuple[str, str]:
    if raw.startswith(b"\xff\xfe"):
        return raw[2:].decode("utf-16-le"), "utf-16-le"
    if raw.startswith(b"\xfe\xff"):
        return raw[2:].decode("utf-16-be"), "utf-16-be"
    if b"\x00" in raw[:256]:
        return raw.decode("utf-16-le"), "utf-16-le"
    return raw.decode("utf-8-sig"), "utf-8"


def encode_common_ini(text: str, encoding: str) -> bytes:
    normalized = text.replace("\r\n", "\n").replace("\r", "\n").replace("\n", "\r\n")
    if encoding == "utf-16-be":
        return b"\xfe\xff" + normalized.encode("utf-16-be")
    if encoding == "utf-16-le":
        return b"\xff\xfe" + normalized.encode("utf-16-le")
    return normalized.encode("utf-8")


def disable_event_sounds(text: str) -> tuple[str, bool]:
    """Return text with one fully disabled [Events] section and whether it changed."""
    normalized = text.replace("\r\n", "\n").replace("\r", "\n")
    lines = normalized.split("\n")
    out: list[str] = []
    inserted = False
    i = 0
    while i < len(lines):
        line = lines[i]
        if EVENTS_HEADER_RE.match(line):
            i += 1
            while i < len(lines) and not SECTION_RE.match(lines[i]):
                i += 1
            if not inserted:
                out.extend(EVENTS_SECTION.split("\n"))
                inserted = True
            continue
        if NOTIFICATION_HEADER_RE.match(line) and not inserted:
            out.extend(EVENTS_SECTION.split("\n"))
            out.append("")
            inserted = True
        out.append(line)
        i += 1
    if not inserted:
        while out and not out[-1].strip():
            out.pop()
        if out:
            out.append("")
        out.extend(EVENTS_SECTION.split("\n"))
    updated = "\n".join(out)
    if not updated.endswith("\n"):
        updated += "\n"
    changed = updated.replace("\r\n", "\n").replace("\r", "\n") != normalized
    return updated, changed


def events_status(text: str) -> tuple[bool, int, bool]:
    """Return (master_enabled, enabled_event_flag_count, has_events_section)."""
    normalized = text.replace("\r\n", "\n").replace("\r", "\n")
    in_events = False
    master = False
    enabled_flags = 0
    has_events = False
    for line in normalized.split("\n"):
        if SECTION_RE.match(line):
            in_events = bool(EVENTS_HEADER_RE.match(line))
            has_events = has_events or in_events
            continue
        if not in_events:
            continue
        key, _, value = line.partition("=")
        key = key.strip()
        value = value.strip().lower()
        if key.lower() == "enable":
            master = value in {"1", "true", "yes"}
        elif key.lower().endswith("enable") and value in {"1", "true", "yes"}:
            enabled_flags += 1
    return master, enabled_flags, has_events


def iter_common_ini(prefixes: list[Path]) -> list[Path]:
    files: list[Path] = []
    for prefix in prefixes:
        files.extend(sorted(prefix.glob("drive_c/Program Files/*/Config/common.ini")))
        files.extend(sorted(prefix.glob("drive_c/Program Files/*/*/Config/common.ini")))
    return sorted(set(files))


def default_prefixes() -> list[Path]:
    home = Path.home()
    return sorted(
        path for path in home.glob(".mt5*") if path.is_dir() and (path / "drive_c").is_dir()
    )


def backup_filename(path: Path, stamp: int) -> str:
    # path = <prefix>/drive_c/Program Files/<terminal>/Config/common.ini
    prefix = path.parents[4].name if len(path.parents) > 4 else "prefix"
    terminal = path.parents[1].name if len(path.parents) > 1 else "terminal"
    return f"{prefix}__{terminal}__{stamp}-common.ini"


def apply_file(path: Path, *, dry_run: bool, backup_dir: Path | None) -> bool:
    raw = path.read_bytes()
    text, encoding = decode_common_ini(raw)
    updated, changed = disable_event_sounds(text)
    if not changed:
        return False
    if not dry_run:
        if backup_dir is not None:
            backup_dir.mkdir(parents=True, exist_ok=True)
            shutil.copy2(path, backup_dir / backup_filename(path, time.time_ns()))
        path.write_bytes(encode_common_ini(updated, encoding))
    return True


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", action="store_true", help="report without writing")
    parser.add_argument("--apply", action="store_true", help="disable event sounds")
    parser.add_argument(
        "--prefix",
        action="append",
        type=Path,
        default=None,
        help="Wine prefix to inspect (repeatable; default: every ~/.mt5*)",
    )
    parser.add_argument(
        "--backup-dir",
        type=Path,
        default=None,
        help="optional directory for pre-change backups",
    )
    args = parser.parse_args(argv)
    if args.check and args.apply:
        parser.error("--check and --apply are mutually exclusive")
    if not args.check and not args.apply:
        parser.error("pass --check or --apply")

    prefixes = args.prefix or default_prefixes()
    files = iter_common_ini(prefixes)
    if not files:
        print("no common.ini files found", file=sys.stderr)
        return 2

    noisy = 0
    changed = 0
    for path in files:
        text, _ = decode_common_ini(path.read_bytes())
        master, flags, has_events = events_status(text)
        noisy_here = not has_events or master or flags > 0
        noisy += int(noisy_here)
        if args.apply:
            did = apply_file(path, dry_run=False, backup_dir=args.backup_dir)
            changed += int(did)
            print(f"{'updated' if did else 'already-silent'}: {path}")
        else:
            print(
                f"{'SOUND-ON' if noisy_here else 'silent'}: {path} "
                f"(section={'yes' if has_events else 'missing'}, "
                f"Enable={'1' if master else '0'}, event_flags_on={flags})"
            )
    if args.apply:
        print(f"updated {changed} of {len(files)} common.ini file(s)")
        return 0
    print(f"{noisy} of {len(files)} common.ini file(s) have sound events enabled")
    return 1 if noisy else 0


if __name__ == "__main__":
    raise SystemExit(main())
