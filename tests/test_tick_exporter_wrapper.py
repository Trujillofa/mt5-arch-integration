"""End-to-end offline tests for tick-spread exporter wrapper validation."""

from __future__ import annotations

import json
import os
import shutil
import stat
import subprocess
from pathlib import Path

import pytest

REPO = Path(__file__).resolve().parents[1]

FAKE_WINE = r'''#!/usr/bin/env python3
import hashlib, json, os, sys
from pathlib import Path

args = sys.argv[1:]
if any(a.startswith("/compile:") for a in args):
    src = next(a.split(":", 1)[1] for a in args if a.startswith("/compile:"))
    Path(src).with_suffix(".ex5").write_bytes(b"fake-ex5")
    sys.exit(0)

mt5 = Path.cwd()
out = mt5 / "MQL5" / "Files" / "mt5_arch" / "costs"
challenge_raw = (out / "export_ticks_challenge.json").read_text()
ch = json.loads(challenge_raw)
run_id = ch["run_id"]
broker = ch["broker"]
csv_name = "tick_spreads_vantage_20260101_20260301.csv"
csv_text = (
    "symbol,broker_symbol,weekday,utc_hour,tick_count,mean_bid,mean_spread_points,"
    "median_spread_points,p90_spread_points,mean_spread_pips,median_spread_pips,"
    "p90_spread_pips,digits,point,contract_size\n"
    "EURUSD,EURUSD,1,1,100,1.1000,8.0,9.0,12.0,0.8,0.9,1.2,5,0.00001,100000\n"
)
csv_bytes = csv_text.encode("utf-8")
(out / csv_name).write_bytes(csv_bytes)
hist_name = "tick_spread_hist_vantage_20260101_20260301.csv"
hist_text = (
    "symbol,broker_symbol,weekday,utc_hour,spread_bin_points,spread_bin_pips,count\n"
    "EURUSD,EURUSD,1,1,9.0,0.9,100\n"
)
hist_bytes = hist_text.encode("utf-8")
(out / hist_name).write_bytes(hist_bytes)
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
    "account_currency": "USD",
    "trade_mode": 0,
    "time_trade_server": "2026.01.09 15:30:00",
    "time_gmt": "2026.01.09 13:30:00",
    "finished_server": "2026.01.09 15:30:01",
    "clock_rule": "America/New_York+7h",
    "clock_rule_version": 1,
    "days": ch["days"],
    "symbols_requested": ch["symbols"],
    "symbols_ok": ch["symbols"],
    "symbols_skipped": [],
    "coverage": [
        {
            "symbol": s,
            "requested_days": ch["days"],
            "days_with_ticks": ch["days"],
            "weekend_closed_days": 0,
            "weekday_zero_days": 0,
            "failed_days": 0,
            "invalid_quotes": 0,
            "ticks": 100,
            "eligible": True,
        }
        for s in ch["symbols"]
    ],
    "copy_errors": 0,
    "failed_days": 0,
    "weekday_zero_days": 0,
    "weekend_closed_days": 0,
    "invalid_quotes": 0,
    "rows": 1,
    "csv_file": csv_name,
    "csv_sha256": hashlib.sha256(csv_bytes).hexdigest(),
    "hist_file": hist_name,
    "hist_sha256": hashlib.sha256(hist_bytes).hexdigest(),
    "hist_rows": 1,
    "commission_usd_per_lot_per_side": 2.5,
    "commission_samples": 10,
    "commission_basis": "per_side",
    "commission_round_trip_multiplier": 2,
    "commission_currency": "USD",
    "commission_source": "deals",
}
(out / "tick_spreads_complete.json").write_text(json.dumps(complete) + "\n")
'''


def _setup(tmp_path: Path) -> tuple[Path, dict[str, str]]:
    repo = tmp_path / "repo"
    (repo / "scripts").mkdir(parents=True)
    for name in ("export-tick-spreads-from-wine-mt5.sh", "lib.sh", "lib_exporter.sh", "exporter_guard.py"):
        shutil.copy2(REPO / "scripts" / name, repo / "scripts" / name)
    (repo / "mql5" / "Scripts").mkdir(parents=True)
    (repo / "mql5" / "Include").mkdir(parents=True)
    shutil.copy2(REPO / "mql5" / "Scripts" / "ExportTickSpreads.mq5", repo / "mql5" / "Scripts")
    shutil.copy2(REPO / "mql5" / "Include" / "FxSymbolRegistry.mqh", repo / "mql5" / "Include")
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
            "SYMBOLS": "EURUSD",
            "DAYS": "60",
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
        ["bash", str(repo / "scripts" / "export-tick-spreads-from-wine-mt5.sh")],
        env=env, capture_output=True, text=True, timeout=30,
    )
    assert proc.returncode == 0, proc.stderr
    exports = repo / "results" / "broker_costs" / "exports" / "vantage"
    manifest = json.loads((exports / "tick_spreads_complete.json").read_text())
    assert "account_login" not in manifest
    assert "shell_login" not in manifest
    assert manifest["shell_login_redacted"] is True
    assert manifest["account_server"] == "Test-Server"
    assert list(exports.glob("tick_spread_hist_*.csv"))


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
        ["bash", str(repo / "scripts" / "export-tick-spreads-from-wine-mt5.sh")],
        env=env, capture_output=True, text=True, timeout=30,
    )
    assert proc.returncode != 0
    assert expected in proc.stderr
    assert not (repo / "results" / "broker_costs" / "exports").exists()
