"""Offline tests for tick-spread aggregation, integrity, and broker cost report."""

from __future__ import annotations

import hashlib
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
HIST_HEADER = "symbol,broker_symbol,weekday,utc_hour,spread_bin_points,spread_bin_pips,count"
DEFAULT_ROWS = [
    "EURUSD,EURUSD,1,1,100,1.1000,8.0,9.0,12.0,0.8,0.9,1.2,5,0.00001,100000",
    "EURUSD,EURUSD,1,2,200,1.1001,11.0,12.0,15.0,1.1,1.2,1.5,5,0.00001,100000",
    "EURUSD,EURUSD,1,5,1000,1.1002,50.0,50.0,60.0,5.0,5.0,6.0,5,0.00001,100000",
    "USDJPY,USDJPY,2,8,50,150.0,6.0,6.0,9.0,0.6,0.6,0.9,3,0.001,100000",
    "XAUUSD,XAUUSD,3,13,10,2000.0,20.0,20.0,30.0,2.0,2.0,3.0,2,0.01,100",
]


def _write_export(
    exports_dir: Path,
    broker: str = "vantage",
    *,
    csv_rows: list[str] | None = None,
    commission: float | None = 2.5,
    source: str | None = "deals",
    currency: str = "USD",
    hist_rows: list[str] | None = None,
    coverage_eligible: bool = True,
    manifest_overrides: dict | None = None,
) -> Path:
    broker_dir = exports_dir / broker
    broker_dir.mkdir(parents=True, exist_ok=True)
    rows = csv_rows or DEFAULT_ROWS
    csv_name = f"tick_spreads_{broker}_20260101_20260301.csv"
    csv_path = broker_dir / csv_name
    csv_text = "\n".join([HEADER, *rows]) + "\n"
    csv_path.write_text(csv_text, encoding="utf-8")
    manifest: dict = {
        "schema_version": 1,
        "exporter_version": "1.0.0",
        "ok": True,
        "broker": broker,
        "run_id": "testrun",
        "clock_rule": "America/New_York+7h",
        "clock_rule_version": 1,
        "account_server": "Test-Server",
        "account_currency": currency,
        "commission_currency": currency,
        "commission_basis": "per_side",
        "commission_round_trip_multiplier": 2,
        "csv_file": csv_name,
        "csv_sha256": hashlib.sha256(csv_path.read_bytes()).hexdigest(),
        "rows": len(rows),
        "copy_errors": 0,
        "failed_days": 0,
        "weekday_zero_days": 0,
        "weekend_closed_days": 2,
        "invalid_quotes": 0,
        "symbols_requested": sorted({r.split(",")[0] for r in rows}),
        "symbols_skipped": [],
        "coverage": [
            {
                "symbol": r.split(",")[0],
                "requested_days": 61,
                "days_with_ticks": 61,
                "weekend_closed_days": 0,
                "weekday_zero_days": 0,
                "failed_days": 0,
                "invalid_quotes": 0,
                "ticks": 100,
                "eligible": coverage_eligible,
            }
            for r in rows
        ],
        "commission_usd_per_lot_per_side": commission,
        "commission_source": source,
        "commission_samples": 10 if commission is not None else 0,
    }
    if source == "override":
        manifest["commission_override_evidence"] = "published schedule fixture"
    if hist_rows is not None:
        hist_name = f"tick_spread_hist_{broker}_20260101_20260301.csv"
        hist_path = broker_dir / hist_name
        hist_path.write_text("\n".join([HIST_HEADER, *hist_rows]) + "\n", encoding="utf-8")
        manifest["hist_file"] = hist_name
        manifest["hist_sha256"] = hashlib.sha256(hist_path.read_bytes()).hexdigest()
        manifest["hist_rows"] = len(hist_rows)
    if manifest_overrides:
        manifest.update(manifest_overrides)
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
    assert bcr.pooled_histogram_median([(0.8, 3), (1.2, 1)]) == 0.8


def test_compute_broker_costs_windows_and_commission(tmp_path: Path) -> None:
    broker_dir = _write_export(tmp_path / "exports")
    payload, extra = bcr.compute_broker_costs(
        broker_dir, generated_at="2026-12-21T00:00:00Z"
    )
    assert payload["EURUSD"] == 1.7
    assert payload["USDJPY"] == 1.35
    assert payload["XAUUSD"] == 7.0
    assert payload["_meta"]["actionable"] is True
    assert payload["_meta"]["window"] == "UTC 01-03, 08-10, 13-15"
    assert payload["_meta"]["commission_status"] == "measured"
    assert payload["_meta"]["generated_utc"] == "2026-12-21T00:00:00Z"
    assert extra["details"]["EURUSD"]["window_ticks"] == 300
    assert extra["details"]["EURUSD"]["spread_pips"] == 1.2


def test_histogram_pooled_median_used_when_present(tmp_path: Path) -> None:
    hist = [
        "EURUSD,EURUSD,1,1,8.0,0.8,300",
        "EURUSD,EURUSD,1,2,12.0,1.2,100",
    ]
    broker_dir = _write_export(tmp_path / "exports", hist_rows=hist)
    payload, extra = bcr.compute_broker_costs(broker_dir)
    # Pooled median of 300@0.8 + 100@1.2 = 0.8; + 2*(2.5/10)=0.5 -> 1.3.
    assert payload["EURUSD"] == 1.3
    assert extra["details"]["EURUSD"]["spread_method"] == "pooled_histogram_median"


def test_modified_csv_rejected(tmp_path: Path) -> None:
    broker_dir = _write_export(tmp_path / "exports")
    csv_path = next(broker_dir.glob("*.csv"))
    csv_path.write_text(
        csv_path.read_text(encoding="utf-8").replace("1.1,1.2,1.5", "1.1,9.2,1.5"),
        encoding="utf-8",
    )
    with pytest.raises(bcr.CostReportError, match="csv_sha256 mismatch"):
        bcr.compute_broker_costs(broker_dir)


def test_unknown_commission_is_diagnostic_not_actionable(tmp_path: Path) -> None:
    exports = tmp_path / "exports"
    _write_export(exports, commission=None, source=None)
    out = tmp_path / "out"
    assert bcr.main(["--exports-dir", str(exports), "--out-dir", str(out)]) == 0
    assert not (out / "vantage.json").exists()
    diagnostic = json.loads((out / "vantage.diagnostic.json").read_text())
    assert diagnostic["_meta"]["actionable"] is False
    assert diagnostic["_meta"]["commission_status"] == "unknown"
    assert "EURUSD" not in diagnostic
    assert diagnostic["_meta"]["spread_only"]["EURUSD"] == 1.2
    summary = (out / "summary.md").read_text()
    assert "DIAGNOSTIC ONLY" in summary


def test_zero_commission_with_deals_is_actionable(tmp_path: Path) -> None:
    broker_dir = _write_export(tmp_path / "exports", commission=0.0, source="deals")
    payload, _ = bcr.compute_broker_costs(broker_dir)
    assert payload["_meta"]["actionable"] is True
    assert payload["_meta"]["commission_status"] == "verified_zero"
    assert payload["EURUSD"] == 1.2


def test_override_commission_requires_evidence_and_usd(tmp_path: Path) -> None:
    broker_dir = _write_export(tmp_path / "exports", commission=2.0, source="override")
    payload, _ = bcr.compute_broker_costs(broker_dir)
    assert payload["_meta"]["commission_status"] == "override"
    bad = _write_export(tmp_path / "exports", broker="eurbroker", currency="EUR")
    with pytest.raises(bcr.CostReportError, match="unsupported commission currency"):
        bcr.compute_broker_costs(bad)


def test_ineligible_coverage_rejected(tmp_path: Path) -> None:
    broker_dir = _write_export(tmp_path / "exports", coverage_eligible=False)
    with pytest.raises(bcr.CostReportError, match="ineligible coverage"):
        bcr.compute_broker_costs(broker_dir)


def test_missing_conversion_pair_raises(tmp_path: Path) -> None:
    rows = ["EURGBP,EURGBP,2,8,50,0.8500,6.0,6.0,9.0,0.6,0.6,0.9,5,0.00001,100000"]
    broker_dir = _write_export(tmp_path / "exports", csv_rows=rows, commission=2.5)
    with pytest.raises(bcr.CostReportError, match="GBPUSD"):
        bcr.compute_broker_costs(broker_dir)


def test_cli_writes_json_and_summary(tmp_path: Path) -> None:
    exports = tmp_path / "exports"
    _write_export(exports)
    out = tmp_path / "out"
    code = bcr.main(
        [
            "--exports-dir",
            str(exports),
            "--out-dir",
            str(out),
            "--generated-at",
            "2026-12-21T00:00:00Z",
        ]
    )
    assert code == 0
    payload = json.loads((out / "vantage.json").read_text())
    assert payload["EURUSD"] == 1.7
    summary = (out / "summary.md").read_text()
    assert "## vantage" in summary
    assert "| EURUSD |" in summary


def test_malformed_csv_returns_one(tmp_path: Path, capsys: pytest.CaptureFixture[str]) -> None:
    rows = ["EURUSD,EURUSD,1,1,not-int,1.1,1,1,1,0.1,0.1,0.1,5,0.00001,100000"]
    exports = tmp_path / "exports"
    _write_export(exports, csv_rows=rows)
    code = bcr.main(["--exports-dir", str(exports), "--out-dir", str(tmp_path / "out")])
    assert code == 1
    assert "error:" in capsys.readouterr().err
