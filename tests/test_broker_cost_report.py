"""Offline tests for tick-spread aggregation and broker cost report."""

from __future__ import annotations

import importlib.util
import json
from pathlib import Path

import pytest

SCRIPT = Path(__file__).resolve().parents[1] / "scripts" / "broker_cost_report.py"
SPEC = importlib.util.spec_from_file_location("broker_cost_report", SCRIPT)
assert SPEC and SPEC.loader
bcr = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(bcr)

HEADER = (
    "symbol,broker_symbol,weekday,utc_hour,tick_count,mean_bid,mean_spread_points,"
    "median_spread_points,p90_spread_points,mean_spread_pips,median_spread_pips,"
    "p90_spread_pips,digits,point,contract_size"
)


def _write_export(
    exports_dir: Path,
    broker: str = "vantage",
    *,
    csv_rows: list[str] | None = None,
    commission: float | None = 2.5,
    source: str | None = "deals",
) -> Path:
    broker_dir = exports_dir / broker
    broker_dir.mkdir(parents=True, exist_ok=True)
    rows = csv_rows or [
        "EURUSD,EURUSD,1,1,100,1.1000,8.0,9.0,12.0,0.8,0.9,1.2,5,0.00001,100000",
        "EURUSD,EURUSD,1,2,200,1.1001,11.0,12.0,15.0,1.1,1.2,1.5,5,0.00001,100000",
        "EURUSD,EURUSD,1,5,1000,1.1002,50.0,50.0,60.0,5.0,5.0,6.0,5,0.00001,100000",
        "USDJPY,USDJPY,2,8,50,150.0,6.0,6.0,9.0,0.6,0.6,0.9,3,0.001,100000",
        "XAUUSD,XAUUSD,3,13,10,2000.0,20.0,20.0,30.0,2.0,2.0,3.0,2,0.01,100",
    ]
    csv_name = f"tick_spreads_{broker}_20260101_20260301.csv"
    (broker_dir / csv_name).write_text("\n".join([HEADER, *rows]) + "\n", encoding="utf-8")
    manifest = {
        "ok": True,
        "broker": broker,
        "run_id": "testrun",
        "account_server": "Test-Server",
        "csv_file": csv_name,
        "csv_sha256": "deadbeef",
        "commission_usd_per_lot_per_side": commission,
        "commission_source": source,
        "commission_samples": 10 if commission is not None else 0,
    }
    (broker_dir / "tick_spreads_complete.json").write_text(
        json.dumps(manifest, indent=2) + "\n", encoding="utf-8"
    )
    return broker_dir


def test_weighted_median_and_pip_points() -> None:
    assert bcr.weighted_median([(0.9, 100), (1.2, 200)]) == 1.2
    assert bcr.weighted_median([(1.0, 1), (3.0, 1)]) == 1.0
    assert bcr.pip_points_for_digits(5) == 10.0
    assert bcr.pip_points_for_digits(3) == 10.0
    assert bcr.pip_points_for_digits(2) == 1.0


def test_compute_broker_costs_windows_and_commission(tmp_path: Path) -> None:
    broker_dir = _write_export(tmp_path / "exports")
    payload, extra = bcr.compute_broker_costs(
        broker_dir, generated_at="2026-12-21T00:00:00Z"
    )
    # EURUSD: weighted median of in-window hours 1-2 = 1.2; +2*(2.5/10) = 1.7.
    assert payload["EURUSD"] == 1.7
    # USDJPY: 0.6 + 2*(2.5/(100000*0.01/150)) = 0.6 + 0.75.
    assert payload["USDJPY"] == 1.35
    # XAUUSD 2-digit: pip_points=1, pip_value=100*0.01=$1; 2 + 2*2.5 = 7.
    assert payload["XAUUSD"] == 7.0
    assert payload["_meta"]["window"] == "UTC 01-03, 08-10, 13-15"
    assert payload["_meta"]["broker"] == "vantage"
    assert payload["_meta"]["generated_utc"] == "2026-12-21T00:00:00Z"
    # Outside-window hour 5 must not affect EURUSD median or window tick count.
    assert extra["details"]["EURUSD"]["window_ticks"] == 300
    assert extra["details"]["EURUSD"]["spread_pips"] == 1.2


def test_compute_without_commission_source(tmp_path: Path) -> None:
    broker_dir = _write_export(tmp_path / "exports", commission=None, source=None)
    payload, _ = bcr.compute_broker_costs(broker_dir)
    assert payload["EURUSD"] == 1.2
    assert payload["USDJPY"] == 0.6
    assert payload["_meta"]["commission_usd_per_lot_per_side"] is None
    assert payload["_meta"]["commission_source"] is None


def test_cli_writes_json_and_summary(tmp_path: Path) -> None:
    exports = tmp_path / "exports"
    _write_export(exports)
    out = tmp_path / "out"
    code = bcr.main([
        "--exports-dir", str(exports),
        "--out-dir", str(out),
        "--generated-at", "2026-12-21T00:00:00Z",
    ])
    assert code == 0
    payload = json.loads((out / "vantage.json").read_text())
    assert payload["EURUSD"] == 1.7
    assert payload["_meta"]["broker"] == "vantage"
    summary = (out / "summary.md").read_text()
    assert "## vantage" in summary
    assert "| EURUSD |" in summary
    assert "UTC 01-03, 08-10, 13-15" in summary


def test_malformed_csv_returns_one(tmp_path: Path, capsys: pytest.CaptureFixture[str]) -> None:
    exports = tmp_path / "exports"
    broker_dir = _write_export(exports, csv_rows=["EURUSD,EURUSD,1,1,not-int,1.1,1,1,1,0.1,0.1,0.1,5,0.00001,100000"])
    assert broker_dir.is_dir()
    code = bcr.main(["--exports-dir", str(exports), "--out-dir", str(tmp_path / "out")])
    assert code == 1
    assert "error:" in capsys.readouterr().err


def test_missing_conversion_pair_raises(tmp_path: Path) -> None:
    rows = ["EURGBP,EURGBP,2,8,50,0.8500,6.0,6.0,9.0,0.6,0.6,0.9,5,0.00001,100000"]
    broker_dir = _write_export(tmp_path / "exports", csv_rows=rows, commission=2.5)
    with pytest.raises(bcr.CostReportError, match="GBPUSD"):
        bcr.compute_broker_costs(broker_dir)
