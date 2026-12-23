#!/usr/bin/env python3
"""Disable MetaTrader 5 event sounds across Wine prefixes.

MT5 stores Tools -> Options -> Events in ``Config/common.ini``. A terminal with
``[Events] Enable=1`` plays ``connect.wav`` / ``alert.wav`` / ``expert.wav`` on
connection changes, alerts, and EA trade events. This helper rewrites only the
``[Events]`` section, preserves every other setting, and keeps the UTF-16LE
encoding MT5 expects.

Safety: ``--apply`` refuses a prefix whose ``terminal64.exe`` is running unless
``--allow-running`` is passed. An external editor can still write in the small
window between the identity check and ``os.replace``; for guaranteed safety,
stop all writers before applying.

Usage:
    python3 scripts/disable_terminal_sounds.py --check
    python3 scripts/disable_terminal_sounds.py --apply
    python3 scripts/disable_terminal_sounds.py --apply --prefix ~/.mt5-ftmo

Exit codes: 0 when every inspected config is silent; 1 when --check finds sound
events enabled; 2 on usage, filesystem, or ambiguous-config errors.
"""

from __future__ import annotations

import argparse
import contextlib
import os
import re
import stat
import sys
import tempfile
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

SECTION_RE = re.compile(r"^\s*\[\s*(?P<name>[^\]]+?)\s*\]\s*$", re.IGNORECASE)
HEADER_LIKE_RE = re.compile(r"^\s*\[")
EVENTS_HEADER_RE = re.compile(r"^\s*\[\s*Events\s*\]\s*$", re.IGNORECASE)
NOTIFICATION_HEADER_RE = re.compile(r"^\s*\[\s*Notification\s*\]\s*$", re.IGNORECASE)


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


def normalize_section_spacing(lines: list[str]) -> list[str]:
    """Keep exactly one blank line before each section header; trim trailing blanks."""
    out: list[str] = []
    for line in lines:
        if SECTION_RE.match(line) and out:
            while out and not out[-1].strip():
                out.pop()
            out.append("")
        out.append(line)
    while out and not out[-1].strip():
        out.pop()
    return out


def validate_common_ini(text: str) -> None:
    """Reject ambiguous configs before any write."""
    normalized = text.replace("\r\n", "\n").replace("\r", "\n")
    events = 0
    in_events = False
    seen_enable = False
    for line in normalized.split("\n"):
        if HEADER_LIKE_RE.match(line) and not SECTION_RE.match(line):
            raise ValueError(f"ambiguous section header: {line!r}")
        if SECTION_RE.match(line):
            if EVENTS_HEADER_RE.match(line):
                events += 1
                in_events = True
            else:
                in_events = False
            continue
        if not in_events:
            continue
        if not line.strip():
            continue
        key, sep, value = line.partition("=")
        if not sep:
            raise ValueError(f"malformed [Events] line: {line!r}")
        if key.strip().lower() == "enable":
            if seen_enable:
                raise ValueError("duplicate [Events] Enable key")
            seen_enable = True
            if value.strip().lower() not in {"0", "1", "true", "false", "yes", "no"}:
                raise ValueError(f"unrecognized [Events] Enable value: {value!r}")
    if events > 1:
        raise ValueError("multiple [Events] sections")


def disable_event_sounds(text: str) -> tuple[str, bool]:
    """Return text with one fully disabled [Events] section and whether it changed."""
    normalized = text.replace("\r\n", "\n").replace("\r", "\n")
    validate_common_ini(normalized)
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
    out = normalize_section_spacing(out)
    updated = "\n".join(out) + "\n"
    changed = updated != normalized
    return updated, changed


def events_status(text: str) -> tuple[bool, int, bool, bool]:
    """Return (master_enabled, enabled_event_flag_count, has_events_section, has_enable)."""
    normalized = text.replace("\r\n", "\n").replace("\r", "\n")
    in_events = False
    master = False
    enabled_flags = 0
    has_events = False
    has_enable = False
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
            has_enable = True
            master = value in {"1", "true", "yes"}
        elif key.lower().endswith("enable") and value in {"1", "true", "yes"}:
            enabled_flags += 1
    return master, enabled_flags, has_events, has_enable


def iter_common_ini(prefixes: list[Path]) -> list[tuple[Path, Path]]:
    files: dict[Path, tuple[Path, Path]] = {}
    for prefix in prefixes:
        base = prefix / "drive_c" / "Program Files"
        if not base.is_dir():
            continue
        for path in base.rglob("Config/common.ini"):
            if path.is_file():
                files[path.resolve()] = (prefix, path)
    return sorted(files.values(), key=lambda item: (item[0].name, str(item[1])))


def default_prefixes() -> list[Path]:
    home = Path.home()
    return sorted(
        path for path in home.glob(".mt5*") if path.is_dir() and (path / "drive_c").is_dir()
    )


def running_terminal_prefixes() -> tuple[set[Path], bool]:
    """WINEPREFIX values of running terminal64.exe processes, plus unknown flag."""
    prefixes: set[Path] = set()
    unknown = False
    for entry in Path("/proc").iterdir():
        if not entry.name.isdigit():
            continue
        try:
            cmdline = (
                (entry / "cmdline").read_bytes().replace(b"\0", b" ").decode("utf-8", "replace")
            )
        except OSError:
            continue
        if "terminal64.exe" not in cmdline or "bash" in cmdline:
            continue
        try:
            environ = (entry / "environ").read_bytes().decode("utf-8", "replace")
        except OSError:
            unknown = True
            continue
        found = False
        for part in environ.split("\0"):
            if part.startswith("WINEPREFIX="):
                value = part.split("=", 1)[1].strip()
                if value:
                    prefixes.add(Path(value).expanduser().resolve())
                found = True
                break
        if not found:
            unknown = True
    return prefixes, unknown


def backup_filename(prefix: Path, path: Path, stamp: int) -> str:
    """Prefix- and path-aware backup name; nested installs cannot collide."""
    try:
        rel = path.relative_to(prefix)
    except ValueError:
        rel = Path(path.name)
    identity = "__".join(rel.parts)
    return f"{prefix.name}__{identity}__{stamp}.bak"


def unique_backup_path(directory: Path, filename: str) -> Path:
    candidate = directory / filename
    counter = 1
    while candidate.exists() or candidate.is_symlink():
        candidate = directory / f"{filename}.{counter}"
        counter += 1
    return candidate


def write_unique_backup(data: bytes, mode: int, backup_dir: Path, filename: str) -> Path:
    """Create a backup without overwriting existing files or following symlinks."""
    backup_dir.mkdir(parents=True, exist_ok=True)
    flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL
    if hasattr(os, "O_NOFOLLOW"):
        flags |= os.O_NOFOLLOW
    counter = 0
    while True:
        candidate = backup_dir / (filename if counter == 0 else f"{filename}.{counter}")
        counter += 1
        try:
            fd = os.open(candidate, flags, mode)
        except FileExistsError:
            continue
        break
    try:
        with os.fdopen(fd, "wb") as handle:
            handle.write(data)
            handle.flush()
            os.fsync(handle.fileno())
        os.chmod(candidate, mode)
    except BaseException:
        with contextlib.suppress(OSError):
            os.unlink(candidate)
        raise
    return candidate


def file_identity(info: os.stat_result) -> tuple[int, int, int, int]:
    return (info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns)


def atomic_write_bytes(path: Path, data: bytes, expected: os.stat_result | None = None) -> None:
    """Replace path atomically without truncating it on an interrupted write."""
    if path.is_symlink():
        raise ValueError(f"refusing to replace symlink: {path}")
    existing = expected or path.stat()
    fd, tmp_name = tempfile.mkstemp(prefix=f".{path.name}.", suffix=".tmp", dir=path.parent)
    try:
        with os.fdopen(fd, "wb") as handle:
            handle.write(data)
            handle.flush()
            os.fsync(handle.fileno())
        os.chmod(tmp_name, stat.S_IMODE(existing.st_mode))
        with contextlib.suppress(PermissionError):
            os.chown(tmp_name, existing.st_uid, existing.st_gid)
        if expected is not None:
            try:
                current = path.stat()
            except OSError as exc:
                raise ValueError(f"config disappeared while updating: {path}") from exc
            if file_identity(current) != file_identity(expected):
                raise ValueError(f"config changed while updating: {path}")
        os.replace(tmp_name, path)
        try:
            dir_fd = os.open(path.parent, os.O_RDONLY)
            try:
                os.fsync(dir_fd)
            finally:
                os.close(dir_fd)
        except OSError:
            pass
    except BaseException:
        with contextlib.suppress(OSError):
            os.unlink(tmp_name)
        raise


def apply_file(path: Path, prefix: Path, *, dry_run: bool, backup_dir: Path | None) -> bool:
    if path.is_symlink():
        raise ValueError(f"refusing to replace symlink: {path}")
    before = path.stat()
    raw = path.read_bytes()
    text, encoding = decode_common_ini(raw)
    validate_common_ini(text)
    master, flags, has_events, has_enable = events_status(text)
    if has_events and has_enable and not master and flags == 0:
        return False
    updated, changed = disable_event_sounds(text)
    if not changed:
        return False
    if not dry_run:
        if backup_dir is not None:
            write_unique_backup(
                raw,
                stat.S_IMODE(before.st_mode),
                backup_dir,
                backup_filename(prefix, path, time.time_ns()),
            )
        atomic_write_bytes(path, encode_common_ini(updated, encoding), expected=before)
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
    parser.add_argument(
        "--allow-running",
        action="store_true",
        help="allow --apply while terminal64.exe is running for a prefix",
    )
    args = parser.parse_args(argv)
    if args.check and args.apply:
        parser.error("--check and --apply are mutually exclusive")
    if not args.check and not args.apply:
        parser.error("pass --check or --apply")

    prefixes = [path.expanduser().resolve() for path in (args.prefix or default_prefixes())]
    files = iter_common_ini(prefixes)
    errors = 0
    if args.prefix is not None:
        found = {prefix for prefix, _ in files}
        for prefix in prefixes:
            if prefix in found:
                continue
            errors += 1
            print(f"ERROR: no common.ini under prefix: {prefix}", file=sys.stderr)
    if not files:
        print("no common.ini files found", file=sys.stderr)
        return 2

    running: set[Path] = set()
    unknown_running = False
    if args.apply:
        running, unknown_running = running_terminal_prefixes()
    noisy = 0
    changed = 0
    for prefix, path in files:
        try:
            text, _ = decode_common_ini(path.read_bytes())
            validate_common_ini(text)
            master, flags, has_events, has_enable = events_status(text)
            noisy_here = not has_events or not has_enable or master or flags > 0
            noisy += int(noisy_here)
            if args.apply:
                if (prefix.resolve() in running or unknown_running) and not args.allow_running:
                    would_change = apply_file(path, prefix, dry_run=True, backup_dir=None)
                    if would_change:
                        errors += 1
                        reason = (
                            f"terminal64 is running for {prefix}"
                            if prefix.resolve() in running
                            else "a terminal64 process has an unreadable WINEPREFIX"
                        )
                        print(
                            f"ERROR: {reason}; stop it or pass --allow-running",
                            file=sys.stderr,
                        )
                    else:
                        print(f"already-silent: {path}")
                    continue
                did = apply_file(path, prefix, dry_run=False, backup_dir=args.backup_dir)
                changed += int(did)
                print(f"{'updated' if did else 'already-silent'}: {path}")
            else:
                print(
                    f"{'SOUND-ON' if noisy_here else 'silent'}: {path} "
                    f"(section={'yes' if has_events else 'missing'}, "
                    f"enable_key={'yes' if has_enable else 'missing'}, "
                    f"Enable={'1' if master else '0'}, event_flags_on={flags})"
                )
        except (OSError, UnicodeError, ValueError) as exc:
            errors += 1
            print(f"ERROR: {path}: {exc}", file=sys.stderr)
    if args.apply:
        print(f"updated {changed} of {len(files)} common.ini file(s)")
        return 2 if errors else 0
    print(f"{noisy} of {len(files)} common.ini file(s) have sound events enabled")
    if errors:
        return 2
    return 1 if noisy else 0


if __name__ == "__main__":
    raise SystemExit(main())
