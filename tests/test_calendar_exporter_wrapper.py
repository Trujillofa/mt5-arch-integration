"""End-to-end offline tests for calendar exporter wrapper validation."""

from __future__ import annotations

import json
import os
import shutil
import stat
import subprocess
from pathlib import Path

import pytest

REPO = Path(__file__).resolve().parents[1]
SCRIPT = REPO / "scripts" / "export-calendar-from-wine-mt5.sh"

FAKE_WINE = r'''#!/usr/bin/env python3
import hashlib, json, os, sys
from pathlib import Path

args = sys.argv[1:]
if any(a.startswith("/compile:") for a in args):
    src = next(a.split(":", 1)[1] for a in args if a.startswith("/compile:"))
    Path(src).with_suffix(".ex5").write_bytes(b"fake-ex5")
    sys.exit(0)

mt5 = Path.cwd()
out = mt5 / "MQL5" / "Files" / "mt5_arch" / "calendar"
challenge_raw = (out / "export_calendar_challenge.json").read_text()
ch = json.loads(challenge_raw)
run_id = ch["run_id"]
broker = ch["broker"]
csv_name = "calendar_values_2026.01.09_2026.01.09.csv"
header = (
    "value_id,event_id,event_code,event_name,country_code,currency,importance,"
    "event_type,sector,frequency,time_mode,unit,multiplier,digits,time_server,"
    "period,revision,actual,forecast,prev,revised_prev,impact_type"
)
event_name = '"Line1\nLine2"' if os.environ.get("FAKE_MULTILINE") else "Nonfarm Payrolls"
row = "1,1001,nonfarm-payrolls," + event_name + ",US,USD,3,0,1,1,0,0,1,3,2026.01.09 15:30:00,,1,256.0,160.0,212.0,218.0,0"
csv_bytes = (header + "\n" + row + "\n").encode("utf-8")
(out / csv_name).write_bytes(csv_bytes)
complete = {
    "schema_version": 1,
    "exporter_version": "1.0.0",
    "ok": True,
    "run_id": run_id,
    "challenge_echo": challenge_raw,
    "broker": broker,
    "terminal_connected": True,
    "account_login": int(os.environ.get("FAKE_LOGIN", "12345")),
    "account_server": os.environ.get("FAKE_SERVER", "Test-Server"),
    "account_company": "Fake",
    "trade_mode": 0,
    "time_trade_server": "2026.01.09 15:30:00",
    "time_gmt": "2026.01.09 13:30:00",
    "finished_server": "2026.01.09 15:30:01",
    "clock_rule": "America/New_York+7h",
    "clock_rule_version": 1,
    "rows": 1,
    "rows_by_country": {"US": 1},
    "countries_requested": ch["countries"],
    "countries_resolved": ch["countries"],
    "countries_missing": [],
    "duplicate_values": 0,
    "metadata_missing": 0,
    "failed_queries": 0,
    "valid_empty_chunks": 0,
    "chunks_exported": 1,
    "first_time_server": "2026.01.09 15:30:00",
    "last_time_server": "2026.01.09 15:30:00",
    "csv_file": csv_name,
    "csv_sha256": hashlib.sha256(csv_bytes).hexdigest(),
}
(out / "calendar_export_complete.json").write_text(json.dumps(complete) + "\n")
'''


def _setup(tmp_path: Path) -> tuple[Path, dict[str, str]]:
    repo = tmp_path / "repo"
    (repo / "scripts").mkdir(parents=True)
    for name in ("export-calendar-from-wine-mt5.sh", "lib.sh", "lib_exporter.sh", "exporter_guard.py"):
        shutil.copy2(REPO / "scripts" / name, repo / "scripts" / name)
    (repo / "mql5" / "Scripts").mkdir(parents=True)
    shutil.copy2(REPO / "mql5" / "Scripts" / "ExportEconomicCalendar.mq5", repo / "mql5" / "Scripts")
    prefix = tmp_path / "prefix"
    mt5 = prefix / "drive_c" / "Program Files" / "MetaTrader 5"
    mt5.mkdir(parents=True)
    (mt5 / "terminal64.exe").write_bytes(b"fake")
    (mt5 / "MetaEditor64.exe").write_bytes(b"fake")
    (mt5 / "Config").mkdir()
    (mt5 / "Config" / "common.ini").write_bytes(
        "Login=12345\r\nServer=Test-Server\r\n".encode("utf-16-le")
    )
    fakebin = tmp_path / "bin"
    fakebin.mkdir()
    wine = fakebin / "wine"
    wine.write_text(FAKE_WINE)
    wine.chmod(wine.stat().st_mode | stat.S_IEXEC)
    proc = tmp_path / "proc"
    proc.mkdir()
    env = dict(os.environ)
    env.update(
        {
            "WINEPREFIX": str(prefix),
            "BROKER": "vantage",
            "PATH": f"{fakebin}:{env['PATH']}",
            "MT5_EXPORTER_PROC_ROOT": str(proc),
        }
    )
    env.pop("EXPORTER_ALLOW_STOP_TERMINAL", None)
    env.pop("EXPECT_LOGIN", None)
    env.pop("EXPECT_SERVER", None)
    return repo, env


def test_wrapper_publishes_and_redacts_login(tmp_path: Path) -> None:
    repo, env = _setup(tmp_path)
    proc = subprocess.run(
        ["bash", str(repo / "scripts" / "export-calendar-from-wine-mt5.sh")],
        env=env, capture_output=True, text=True, timeout=30,
    )
    assert proc.returncode == 0, proc.stderr
    manifests = list((repo / "results" / "calendar" / "manifests").glob("*.json"))
    assert len(manifests) == 1
    manifest = json.loads(manifests[0].read_text())
    assert "account_login" not in manifest
    assert "shell_login" not in manifest
    assert manifest["shell_login_redacted"] is True
    assert manifest["account_server"] == "Test-Server"


@pytest.mark.parametrize(
    ("env_override", "expected"),
    [
        ({"FAKE_LOGIN": "99999"}, "account_login_mismatch"),
        ({"FAKE_SERVER": "Wrong-Server"}, "account_server_mismatch"),
    ],
)
def test_wrapper_rejects_wrong_account(
    tmp_path: Path, env_override: dict[str, str], expected: str
) -> None:
    repo, env = _setup(tmp_path)
    env.update(env_override)
    proc = subprocess.run(
        ["bash", str(repo / "scripts" / "export-calendar-from-wine-mt5.sh")],
        env=env, capture_output=True, text=True, timeout=30,
    )
    assert proc.returncode != 0
    assert expected in proc.stderr
    assert not (repo / "results" / "calendar" / "manifests").exists()


def test_wrapper_counts_logical_multiline_csv_rows(tmp_path: Path) -> None:
    repo, env = _setup(tmp_path)
    env["FAKE_MULTILINE"] = "1"
    proc = subprocess.run(
        ["bash", str(repo / "scripts" / "export-calendar-from-wine-mt5.sh")],
        env=env, capture_output=True, text=True, timeout=30,
    )
    assert proc.returncode == 0, proc.stderr
    manifests = list((repo / "results" / "calendar" / "manifests").glob("*.json"))
    assert len(manifests) == 1
