"""Tests for scripts/disable_terminal_sounds.py."""

from __future__ import annotations

import importlib.util
import stat
from pathlib import Path

import pytest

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
    master, flags, has_events, has_enable = dts.events_status(updated)
    assert master is False
    assert flags == 0
    assert has_events is True
    assert has_enable is True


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


def test_disable_event_sounds_is_idempotent_when_inserting_before_notification() -> None:
    original = "[Common]\nLogin=1\n[Notification]\nEnable=0\nTrade=1\n"
    once, changed = dts.disable_event_sounds(original)
    assert changed
    twice, changed_again = dts.disable_event_sounds(once)
    assert not changed_again
    assert twice == once


def test_indented_section_header_after_events_is_preserved() -> None:
    original = "[Events]\nEnable=1\n  [Common]\nLogin=42\n"
    updated, changed = dts.disable_event_sounds(original)
    assert changed
    assert "  [Common]\nLogin=42" in updated
    assert updated.count("[Events]") == 1
    master, flags, _, _ = dts.events_status(updated)
    assert master is False
    assert flags == 0


def test_ambiguous_header_is_rejected_before_writing() -> None:
    with pytest.raises(ValueError, match="ambiguous section header"):
        dts.disable_event_sounds("[Events]\nEnable=1\n[Common] extra\nLogin=1\n")
    with pytest.raises(ValueError, match="ambiguous section header"):
        dts.disable_event_sounds("[Events]\nEnable=1\n[Common Login=42\n")


def test_duplicate_events_sections_are_rejected() -> None:
    with pytest.raises(ValueError, match="multiple \\[Events\\] sections"):
        dts.disable_event_sounds("[Events]\nEnable=1\n[Common]\nLogin=1\n[Events]\nAlertEnable=0\n")


def test_duplicate_enable_key_is_rejected() -> None:
    with pytest.raises(ValueError, match="duplicate \\[Events\\] Enable key"):
        dts.disable_event_sounds("[Events]\nEnable=1\nEnable=0\n")


def test_unrecognized_enable_value_is_rejected() -> None:
    with pytest.raises(ValueError, match="unrecognized \\[Events\\] Enable value"):
        dts.disable_event_sounds("[Events]\nEnable=01\n")


def test_malformed_event_line_is_rejected() -> None:
    with pytest.raises(ValueError, match="malformed \\[Events\\] line"):
        dts.disable_event_sounds("[Events]\nEnable=1\nnot-a-key-value\n")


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


def test_backup_filename_uses_prefix_and_nested_path() -> None:
    prefix = Path("/home/user/.mt5-wsf")
    path = prefix / "drive_c/Program Files/Nested/Brand/Config/common.ini"
    name = dts.backup_filename(prefix, path, 123)
    assert name == (".mt5-wsf__drive_c__Program Files__Nested__Brand__Config__common.ini__123.bak")


def test_unique_backup_path_never_overwrites(tmp_path: Path) -> None:
    (tmp_path / "backup.bak").write_text("original", encoding="utf-8")
    (tmp_path / "backup.bak.1").symlink_to(tmp_path / "missing-target")
    target = dts.unique_backup_path(tmp_path, "backup.bak")
    assert target.name == "backup.bak.2"
    target.write_text("second", encoding="utf-8")
    assert (tmp_path / "backup.bak").read_text(encoding="utf-8") == "original"
    assert not (tmp_path / "missing-target").exists()


def test_write_unique_backup_skips_existing_and_dangling_symlink(tmp_path: Path) -> None:
    backups = tmp_path / "backups"
    backups.mkdir()
    (backups / "b.bak").write_bytes(b"existing")
    (backups / "b.bak.1").symlink_to(tmp_path / "must-not-be-created")
    written = dts.write_unique_backup(b"fresh-data", 0o600, backups, "b.bak")
    assert written.name == "b.bak.2"
    assert written.read_bytes() == b"fresh-data"
    assert (backups / "b.bak").read_bytes() == b"existing"
    assert not (tmp_path / "must-not-be-created").exists()


def test_cli_check_returns_2_on_ambiguous_or_malformed_config(tmp_path: Path) -> None:
    prefix = tmp_path / ".mt5-bad"
    config = prefix / "drive_c/Program Files/Bad Terminal/Config/common.ini"
    config.parent.mkdir(parents=True)
    config.write_bytes(dts.encode_common_ini("[Events]\nEnable=0\nnot-a-key-value\n", "utf-16-le"))
    assert dts.main(["--check", "--prefix", str(prefix)]) == 2
    assert dts.main(["--apply", "--prefix", str(prefix)]) == 2


def test_atomic_write_detects_concurrent_save(tmp_path: Path) -> None:
    path = tmp_path / "common.ini"
    path.write_bytes(b"old")
    before = path.stat()
    path.write_bytes(b"changed-by-terminal")
    with pytest.raises(ValueError, match="config changed while updating"):
        dts.atomic_write_bytes(path, b"new", expected=before)
    assert path.read_bytes() == b"changed-by-terminal"
    assert not list(tmp_path.glob(".common.ini.*.tmp"))


def test_missing_events_enable_key_is_not_silent() -> None:
    text = "[Events]\nAlertEnable=0\n"
    master, flags, has_events, has_enable = dts.events_status(text)
    assert master is False
    assert flags == 0
    assert has_events is True
    assert has_enable is False


def test_events_header_with_inner_spaces_is_recognized() -> None:
    updated, changed = dts.disable_event_sounds("[Common]\nLogin=1\n[ Events ]\nEnable=1\n")
    assert changed
    assert updated.count("[Events]") == 1
    master, flags, has_events, has_enable = dts.events_status(updated)
    assert master is False
    assert flags == 0
    assert has_events is True
    assert has_enable is True


def test_apply_file_does_not_rewrite_missing_enable_key(tmp_path: Path) -> None:
    config = tmp_path / "common.ini"
    config.write_bytes(
        dts.encode_common_ini("[Common]\nLogin=1\n[Events]\nAlertEnable=0\n", "utf-16-le")
    )
    backups = tmp_path / "backups"
    assert dts.apply_file(config, tmp_path, dry_run=False, backup_dir=backups) is True
    text, _ = dts.decode_common_ini(config.read_bytes())
    assert "Enable=0" in text
    assert len(list(backups.iterdir())) == 1


def test_atomic_write_preserves_permissions_and_content(tmp_path: Path) -> None:
    path = tmp_path / "common.ini"
    path.write_bytes(b"old")
    path.chmod(0o640)
    dts.atomic_write_bytes(path, b"new")
    assert path.read_bytes() == b"new"
    assert stat.S_IMODE(path.stat().st_mode) == 0o640
    assert not list(tmp_path.glob(".common.ini.*.tmp"))


def test_atomic_write_interrupted_replace_leaves_original(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    path = tmp_path / "common.ini"
    path.write_bytes(b"old")

    def fail_replace(src: str, dst: str) -> None:
        raise OSError("simulated replace failure")

    monkeypatch.setattr(dts.os, "replace", fail_replace)
    with pytest.raises(OSError, match="simulated replace failure"):
        dts.atomic_write_bytes(path, b"new")
    assert path.read_bytes() == b"old"
    assert not list(tmp_path.glob(".common.ini.*.tmp"))


def test_apply_file_rejects_symlink_before_backup(tmp_path: Path) -> None:
    target = tmp_path / "target.ini"
    target.write_bytes(b"target")
    link = tmp_path / "common.ini"
    link.symlink_to(target)
    backups = tmp_path / "backups"
    with pytest.raises(ValueError, match="refusing to replace symlink"):
        dts.apply_file(link, tmp_path, dry_run=False, backup_dir=backups)
    assert not backups.exists()


def test_apply_file_silent_config_is_not_rewritten(tmp_path: Path) -> None:
    config = tmp_path / "common.ini"
    original = b"\xff\xfe" + "[Common]\r\nLogin=1\r\n[Events]\r\nEnable=0\r\n".encode("utf-16-le")
    config.write_bytes(original)
    backups = tmp_path / "backups"
    assert dts.apply_file(config, tmp_path, dry_run=False, backup_dir=backups) is False
    assert config.read_bytes() == original
    assert not backups.exists()


def test_cli_bad_prefix_returns_error(tmp_path: Path) -> None:
    assert dts.main(["--check", "--prefix", str(tmp_path / "missing")]) == 2


def test_cli_refuses_apply_while_terminal_is_running(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    prefix = tmp_path / ".mt5-running"
    config = prefix / "drive_c/Program Files/Running Terminal/Config/common.ini"
    config.parent.mkdir(parents=True)
    original = dts.encode_common_ini("[Common]\nLogin=1\n[Events]\nEnable=1\n", "utf-16-le")
    config.write_bytes(original)
    monkeypatch.setattr(dts, "running_terminal_prefixes", lambda: ({prefix.resolve()}, False))

    assert dts.main(["--apply", "--prefix", str(prefix)]) == 2
    assert config.read_bytes() == original
    assert dts.main(["--apply", "--allow-running", "--prefix", str(prefix)]) == 0
    text, _ = dts.decode_common_ini(config.read_bytes())
    assert "Enable=0" in text


def test_cli_refuses_apply_when_terminal_prefix_is_unreadable(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    prefix = tmp_path / ".mt5-unknown"
    config = prefix / "drive_c/Program Files/Unknown Terminal/Config/common.ini"
    config.parent.mkdir(parents=True)
    original = dts.encode_common_ini("[Common]\nLogin=1\n[Events]\nEnable=1\n", "utf-16-le")
    config.write_bytes(original)
    monkeypatch.setattr(dts, "running_terminal_prefixes", lambda: (set(), True))

    assert dts.main(["--apply", "--prefix", str(prefix)]) == 2
    assert config.read_bytes() == original


def test_apply_file_detects_interleaved_save_between_check_and_replace(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    config = tmp_path / "common.ini"
    config.write_bytes(
        dts.encode_common_ini("[Common]\nLogin=1\n[Events]\nEnable=1\n", "utf-16-le")
    )
    interleaved = dts.encode_common_ini("[Common]\nLogin=2\n[Events]\nEnable=1\n", "utf-16-le")

    def save_during_write(path: str, uid: int, gid: int) -> None:
        config.write_bytes(interleaved)

    monkeypatch.setattr(dts.os, "chown", save_during_write)
    with pytest.raises(ValueError, match="config changed while updating"):
        dts.apply_file(config, tmp_path, dry_run=False, backup_dir=None)
    assert config.read_bytes() == interleaved
    assert not list(tmp_path.glob(".common.ini.*.tmp"))


def test_cli_apply_and_check(tmp_path: Path) -> None:
    prefix = tmp_path / ".mt5-test"
    config = prefix / "drive_c/Program Files/Test Terminal/Config/common.ini"
    config.parent.mkdir(parents=True)
    config.write_bytes(
        dts.encode_common_ini("[Common]\nLogin=1\n[Events]\nEnable=1\n", "utf-16-le")
    )
    backups = tmp_path / "backups"

    assert dts.main(["--apply", "--prefix", str(prefix), "--backup-dir", str(backups)]) == 0
    text, _ = dts.decode_common_ini(config.read_bytes())
    master, flags, has_events, has_enable = dts.events_status(text)
    assert master is False
    assert flags == 0
    assert has_events is True
    assert has_enable is True
    backup_files = list(backups.iterdir())
    assert len(backup_files) == 1
    assert backup_files[0].name.startswith(
        ".mt5-test__drive_c__Program Files__Test Terminal__Config__common.ini"
    )

    assert dts.main(["--check", "--prefix", str(prefix)]) == 0
    assert dts.main(["--apply", "--prefix", str(prefix), "--backup-dir", str(backups)]) == 0
    assert len(list(backups.iterdir())) == 1, "already-silent config must not create another backup"
