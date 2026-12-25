"""Control.json gate for the manual three-firm live-copy script."""

from __future__ import annotations

import importlib.util
from pathlib import Path

import pytest

SCRIPT = (
    Path(__file__).resolve().parents[1]
    / "apps"
    / "seven-desk"
    / "scripts"
    / "run-three-firm-live-copy.py"
)
SPEC = importlib.util.spec_from_file_location("three_firm_live_copy", SCRIPT)
assert SPEC and SPEC.loader
mod = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(mod)


def test_control_gate_blocks_open_but_not_close(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    brand = tmp_path / "Brand"
    files = brand / "MQL5/Files/mt5_arch"
    files.mkdir(parents=True)
    firm = {
        "prefix": tmp_path,
        "role": "master",
        "confirm": "C",
        "login": "1",
        "needle": "N",
        "symbol": "EURUSD",
        "magic": 1,
    }
    monkeypatch.setattr(mod, "brand_dir", lambda _firm: brand)
    monkeypatch.setattr(mod, "control_present", lambda _firm: True)

    with pytest.raises(mod.ControlBlocked):
        mod.write_request(firm, "open", "req-open")
    assert not (files / "desk_live_order_request.txt").exists()

    written = mod.write_request(firm, "close", "req-close")
    assert written == files
    assert "action=close" in (files / "desk_live_order_request.txt").read_text()


def test_main_preflight_blocks_all_opens(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(mod, "control_present", lambda _firm: True)
    monkeypatch.setattr(mod, "start_background", lambda _firm: pytest.fail("must not start"))
    assert mod.main() == 2


def test_main_still_closes_after_midrun_copy_block(monkeypatch: pytest.MonkeyPatch) -> None:
    calls: list[tuple[str, str]] = []

    monkeypatch.setattr(mod, "control_present", lambda _firm: False)
    monkeypatch.setattr(mod, "start_background", lambda _firm: None)
    monkeypatch.setattr(mod, "wait_snapshots", lambda: None)
    monkeypatch.setattr(mod.time, "sleep", lambda _seconds: None)

    def fake_action(name: str, _firm: dict, action: str) -> dict:
        calls.append((name, action))
        if action == "open" and name == "wsf":
            return {"ok": False, "stage": "control", "reason": "blocked"}
        return {"ok": True}

    monkeypatch.setattr(mod, "run_action", fake_action)
    assert mod.main() == 1
    assert ("ftmo", "close") in calls
    assert ("wsf", "close") in calls
    assert ("fundednext", "close") in calls
