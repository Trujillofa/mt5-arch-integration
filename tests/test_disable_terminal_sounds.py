"""Tests for scripts/disable_terminal_sounds.py."""

from __future__ import annotations

import importlib.util
from pathlib import Path

SCRIPT = Path(__file__).resolve().parents[1] / "scripts" / "disable_terminal_sounds.py"
SPEC = importlib.util.spec_from_file_location("disable_terminal_sounds", SCRIPT)
assert SPEC and SPEC.loader
dts = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(dts)


def test_disable_event_sounds_replaces_section_and_preserves_others() -> None:
    original = (
        "[Common]\r\n"
        "Login=123\r\n"
        "[Events]\r\n"
        "Enable=1\r\n"
        "Alert=alert.wav\r\n"
        "AlertEnable=1\r\n"
        "[Notification]\r\n"
        "Enable=0\r\n"
        "Trade=1\r\n"
    )
    updated, changed = dts.disable_event_sounds(original)
    assert changed
    assert "[Common]\nLogin=123" in updated
    assert "[Notification]\nEnable=0\nTrade=1" in updated
    assert "Enable=0" in updated
    assert "AlertEnable=0" in updated
    assert "Expert AdvisorEnable=0" in updated
    assert "Enable=1" not in updated
    master, flags, has_events = dts.events_status(updated)
    assert master is False
    assert flags == 0
    assert has_events is True


def test_disable_event_sounds_inserts_before_notification() -> None:
    original = "[Common]\nLogin=1\n[Notification]\nEnable=0\nTrade=1\n"
    updated, changed = dts.disable_event_sounds(original)
    assert changed
    assert updated.index("[Events]") < updated.index("[Notification]")
    assert updated.count("[Events]") == 1
    assert "AlertEnable=0" in updated


def test_disable_event_sounds_is_idempotent() -> None:
    once, changed = dts.disable_event_sounds("[Common]\nLogin=1\n[Events]\nEnable=1\n")
    assert changed
    twice, changed_again = dts.disable_event_sounds(once)
    assert not changed_again
    assert twice == once


def test_utf16_round_trip_preserves_encoding() -> None:
    original = "[Common]\r\nLogin=5\r\n[Events]\r\nEnable=1\r\n"
    raw = dts.encode_common_ini(original, "utf-16-le")
    assert raw.startswith(b"\xff\xfe")
    text, encoding = dts.decode_common_ini(raw)
    assert encoding == "utf-16-le"
    updated, changed = dts.disable_event_sounds(text)
    assert changed
    assert "Enable=0" in updated
    assert b"\x00" in dts.encode_common_ini(updated, encoding)


def test_backup_filename_includes_prefix_and_terminal() -> None:
    path = Path(
        "/home/user/.mt5-wsf/drive_c/Program Files/WSFmarkets MT5 Terminal/Config/common.ini"
    )
    name = dts.backup_filename(path, 123)
    assert name == ".mt5-wsf__WSFmarkets MT5 Terminal__123-common.ini"
