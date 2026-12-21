"""Offline tests for the Wine prefix exporter process guard."""

from __future__ import annotations

import importlib.util
from pathlib import Path

SCRIPT = Path(__file__).resolve().parents[1] / "scripts" / "exporter_guard.py"
SPEC = importlib.util.spec_from_file_location("exporter_guard", SCRIPT)
assert SPEC and SPEC.loader
guard = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(guard)


def _fake_proc(root: Path, pid: int, prefix: str, cmd: str, starttime: int = 12345) -> None:
    pdir = root / str(pid)
    pdir.mkdir(parents=True, exist_ok=True)
    (pdir / "cmdline").write_bytes(cmd.encode() + b"\x00")
    (pdir / "environ").write_bytes(f"WINEPREFIX={prefix}\x00".encode())
    parts = ["S"] + ["0"] * 49
    parts[19] = str(starttime)
    (pdir / "stat").write_text(f"{pid} (terminal64.exe) " + " ".join(parts) + "\n")


def test_lists_only_exact_prefix_terminals(tmp_path: Path) -> None:
    proc = tmp_path / "proc"
    _fake_proc(proc, 101, "/tmp/prefix-a", "/wine/terminal64.exe /portable")
    _fake_proc(proc, 102, "/tmp/prefix-b", "/wine/terminal64.exe /portable")
    _fake_proc(proc, 103, "/tmp/prefix-a", "/wine/MetaEditor64.exe /compile:x")
    found = guard.list_prefix_terminals("/tmp/prefix-a", proc_root=proc)
    assert [item["pid"] for item in found] == [101]
    assert found[0]["starttime"] == 12345


def test_marker_filter_and_exclude_parse(tmp_path: Path) -> None:
    proc = tmp_path / "proc"
    _fake_proc(proc, 201, "/tmp/p", "/wine/terminal64.exe /config:export_calendar.ini")
    _fake_proc(proc, 202, "/tmp/p", "/wine/terminal64.exe /config:export_ticks.ini")
    found = guard.list_prefix_terminals(
        "/tmp/p", proc_root=proc, marker="export_calendar.ini"
    )
    assert [item["pid"] for item in found] == [201]
    assert guard._parse_exclude("201,202") == {201, 202}


def test_check_refuses_running_terminal_without_override(
    tmp_path: Path, monkeypatch, capsys
) -> None:
    proc = tmp_path / "proc"
    _fake_proc(proc, 301, "/tmp/p", "/wine/terminal64.exe /portable")
    monkeypatch.setenv("MT5_EXPORTER_PROC_ROOT", str(proc))
    assert guard.main(["check", "/tmp/p"]) == 2
    err = capsys.readouterr().err
    assert "refusing" in err
    assert "301" in err


def test_check_allows_when_prefix_clear(tmp_path: Path, monkeypatch, capsys) -> None:
    proc = tmp_path / "proc"
    _fake_proc(proc, 401, "/tmp/other", "/wine/terminal64.exe /portable")
    monkeypatch.setenv("MT5_EXPORTER_PROC_ROOT", str(proc))
    assert guard.main(["check", "/tmp/p"]) == 0
    assert "no_running_terminals" in capsys.readouterr().out


def test_pids_returns_empty_for_missing_proc(tmp_path: Path, monkeypatch, capsys) -> None:
    monkeypatch.setenv("MT5_EXPORTER_PROC_ROOT", str(tmp_path / "missing"))
    assert guard.main(["pids", "/tmp/p"]) == 0
    assert capsys.readouterr().out.strip() == ""


def test_uncertain_terminal_identity_fails_closed(tmp_path: Path, monkeypatch, capsys) -> None:
    proc = tmp_path / "proc"
    pdir = proc / "501"
    pdir.mkdir(parents=True)
    (pdir / "cmdline").write_bytes(b"/wine/terminal64.exe\x00/portable\x00")
    # environ intentionally missing -> unreadable identity
    monkeypatch.setenv("MT5_EXPORTER_PROC_ROOT", str(proc))
    assert guard.main(["check", "/tmp/p"]) == 4
    assert "uncertain" in capsys.readouterr().err
    assert guard.main(["pids", "/tmp/p"]) == 4


def test_cleanup_filters_exclude_marker_and_starttime(tmp_path: Path, monkeypatch, capsys) -> None:
    proc = tmp_path / "proc"
    _fake_proc(proc, 601, "/tmp/p", "/wine/terminal64.exe /config:run-123.ini", starttime=100)
    _fake_proc(proc, 602, "/tmp/p", "/wine/terminal64.exe /config:run-123.ini", starttime=900)
    monkeypatch.setenv("MT5_EXPORTER_PROC_ROOT", str(proc))
    # 601 excluded; 602 older than min-starttime -> nothing cleaned (no kill attempted).
    assert guard.main(
        ["cleanup", "/tmp/p", "--exclude", "601", "--marker", "run-123.ini", "--min-starttime", "950"]
    ) == 0
    assert capsys.readouterr().out.strip() == "cleanup_none"


def test_scan_ignores_missing_proc_root(tmp_path: Path) -> None:
    scan = guard.scan_prefix("/tmp/p", proc_root=tmp_path / "missing")
    assert scan == {"terminals": [], "uncertain": []}
