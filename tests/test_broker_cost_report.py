"""Offline tests for tick-spread aggregation, integrity, and broker cost report."""

from __future__ import annotations

import hashlib
import importlib.util
import json
import shutil
from collections import defaultdict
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
DEFAULT_HIST = [
    "EURUSD,EURUSD,1,1,9.0,0.9,100",
    "EURUSD,EURUSD,1,2,12.0,1.2,200",
    "EURUSD,EURUSD,1,5,50.0,5.0,1000",
    "USDJPY,USDJPY,2,8,6.0,0.6,50",
    "XAUUSD,XAUUSD,3,13,20.0,2.0,10",
]


def _write_clock_rules(
    tmp_path: Path,
    *,
    status: str = "verified",
    evidence: str | None = "fixture-evidence",
    base_tz: str = "America/New_York",
    offset_hours: int = 7,
    rule_version: int = 1,
    broker: str | None = None,
) -> Path:
    path = tmp_path / "broker_install_dirs.json"
    rule = {
        "base_tz": base_tz,
        "offset_hours": offset_hours,
        "status": status,
        "evidence": evidence,
        "rule_version": rule_version,
    }
    if broker is not None:
        rule["broker"] = broker
    path.write_text(
        json.dumps({"_server_tz_rules": {"vantage": {"server_tz_rule": rule}}}),
        encoding="utf-8",
    )
    return path


def _write_export(
    exports_dir: Path,
    broker: str = "vantage",
    *,
    csv_rows: list[str] | None = None,
    hist_rows: list[str] | None = None,
    commission: float | None = 2.5,
    source: str | None = "deals",
    currency: str = "USD",
    basis: str = "per_side",
    multiplier: int = 2,
    coverage_eligible: bool = True,
    manifest_overrides: dict | None = None,
) -> Path:
    broker_dir = exports_dir / broker
    broker_dir.mkdir(parents=True, exist_ok=True)
    rows = csv_rows or DEFAULT_ROWS
    csv_name = f"tick_spreads_{broker}_20260101_20260301.csv"
    csv_path = broker_dir / csv_name
    csv_path.write_text("\n".join([HEADER, *rows]) + "\n", encoding="utf-8")

    hist = hist_rows if hist_rows is not None else DEFAULT_HIST
    hist_name = f"tick_spread_hist_{broker}_20260101_20260301.csv"
    hist_path = broker_dir / hist_name
    hist_path.write_text("\n".join([HIST_HEADER, *hist]) + "\n", encoding="utf-8")

    ticks_by_symbol: dict[str, int] = defaultdict(int)
    for row in rows:
        parts = row.split(",")
        ticks_by_symbol[parts[0]] += int(parts[4])
    coverage = [
        {
            "symbol": symbol,
            "requested_days": 61,
            "days_with_ticks": 61,
            "weekend_closed_days": 0,
            "weekday_zero_days": 0,
            "failed_days": 0,
            "invalid_quotes": 0,
            "ticks": ticks,
            "eligible": coverage_eligible,
        }
        for symbol, ticks in sorted(ticks_by_symbol.items())
    ]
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
        "commission_basis": basis,
        "commission_round_trip_multiplier": multiplier,
        "csv_file": csv_name,
        "csv_sha256": hashlib.sha256(csv_path.read_bytes()).hexdigest(),
        "rows": len(rows),
        "hist_file": hist_name,
        "hist_sha256": hashlib.sha256(hist_path.read_bytes()).hexdigest(),
        "hist_rows": len(hist),
        "copy_errors": 0,
        "failed_days": 0,
        "weekday_zero_days": 0,
        "weekend_closed_days": 2,
        "invalid_quotes": 0,
        "symbols_requested": sorted(ticks_by_symbol),
        "symbols_skipped": [],
        "coverage": coverage,
        "commission_usd_per_lot_per_side": commission,
        "commission_source": source,
        "commission_samples": 10 if commission is not None else 0,
    }
    if source == "override":
        manifest["commission_override_evidence"] = "published schedule fixture"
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
    rules = _write_clock_rules(tmp_path)
    payload, extra = bcr.compute_broker_costs(
        broker_dir, generated_at="2026-12-21T00:00:00Z", clock_rules_path=rules
    )
    assert payload["EURUSD"] == 1.7
    assert payload["USDJPY"] == 1.35
    assert payload["XAUUSD"] == 7.0
    assert payload["_meta"]["actionable"] is True
    assert payload["_meta"]["window"] == "UTC 01-03, 08-10, 13-15"
    assert payload["_meta"]["commission_status"] == "measured"
    assert payload["_meta"]["clock_rule_status"] == "verified"
    assert payload["_meta"]["generated_utc"] == "2026-12-21T00:00:00Z"
    assert extra["details"]["EURUSD"]["window_ticks"] == 300
    assert extra["details"]["EURUSD"]["spread_pips"] == 1.2


def test_pooled_histogram_median_differs_from_hourly_weighted(tmp_path: Path) -> None:
    rows = [
        "EURUSD,EURUSD,1,1,100,1.1000,10.0,10.0,12.0,1.0,1.0,1.2,5,0.00001,100000",
        "EURUSD,EURUSD,1,2,100,1.1001,12.0,12.0,15.0,1.2,1.2,1.5,5,0.00001,100000",
    ]
    hist = [
        "EURUSD,EURUSD,1,1,8.0,0.8,50",
        "EURUSD,EURUSD,1,1,12.0,1.2,50",
        "EURUSD,EURUSD,1,2,12.0,1.2,100",
    ]
    broker_dir = _write_export(tmp_path / "exports", csv_rows=rows, hist_rows=hist)
    payload, extra = bcr.compute_broker_costs(
        broker_dir, clock_rules_path=_write_clock_rules(tmp_path)
    )
    # Hourly weighted median would be 1.0; pooled histogram median is 1.2.
    assert extra["details"]["EURUSD"]["spread_pips"] == 1.2
    assert payload["EURUSD"] == 1.7


def test_modified_csv_rejected(tmp_path: Path) -> None:
    broker_dir = _write_export(tmp_path / "exports")
    csv_path = next(broker_dir.glob("tick_spreads_*.csv"))
    csv_path.write_text(
        csv_path.read_text(encoding="utf-8").replace("1.1,1.2,1.5", "1.1,9.2,1.5"),
        encoding="utf-8",
    )
    with pytest.raises(bcr.CostReportError, match="csv_sha256 mismatch"):
        bcr.compute_broker_costs(broker_dir, clock_rules_path=_write_clock_rules(tmp_path))


def test_modified_histogram_rejected(tmp_path: Path) -> None:
    broker_dir = _write_export(tmp_path / "exports")
    hist_path = next(broker_dir.glob("tick_spread_hist_*.csv"))
    hist_path.write_text(hist_path.read_text(encoding="utf-8") + "EURUSD,EURUSD,1,1,9.0,0.9,1\n")
    with pytest.raises(bcr.CostReportError, match="hist_sha256 mismatch"):
        bcr.compute_broker_costs(broker_dir, clock_rules_path=_write_clock_rules(tmp_path))


def test_inconsistent_histogram_counts_rejected(tmp_path: Path) -> None:
    hist = list(DEFAULT_HIST)
    hist[0] = "EURUSD,EURUSD,1,1,9.0,0.9,90"  # summary bucket has 100 ticks
    broker_dir = _write_export(tmp_path / "exports", hist_rows=hist)
    with pytest.raises(bcr.CostReportError, match="histogram count"):
        bcr.compute_broker_costs(broker_dir, clock_rules_path=_write_clock_rules(tmp_path))


def test_missing_requested_symbol_rejected(tmp_path: Path) -> None:
    broker_dir = _write_export(
        tmp_path / "exports",
        manifest_overrides={"symbols_requested": ["EURUSD", "USDJPY", "XAUUSD", "MISSING"]},
    )
    with pytest.raises(bcr.CostReportError, match="requested/coverage symbol mismatch"):
        bcr.compute_broker_costs(broker_dir, clock_rules_path=_write_clock_rules(tmp_path))


def test_incomplete_coverage_record_rejected(tmp_path: Path) -> None:
    broker_dir = _write_export(
        tmp_path / "exports", manifest_overrides={"coverage": [{"eligible": True}]}
    )
    with pytest.raises(bcr.CostReportError, match="coverage entry missing"):
        bcr.compute_broker_costs(broker_dir, clock_rules_path=_write_clock_rules(tmp_path))


def test_unknown_commission_is_diagnostic_not_actionable(tmp_path: Path) -> None:
    exports = tmp_path / "exports"
    _write_export(exports, commission=None, source=None)
    out = tmp_path / "out"
    rules = _write_clock_rules(tmp_path)
    assert (
        bcr.main(
            ["--exports-dir", str(exports), "--out-dir", str(out), "--clock-rules", str(rules)]
        )
        == 0
    )
    assert not (out / "vantage.json").exists()
    diagnostic = json.loads((out / "vantage.diagnostic.json").read_text())
    assert diagnostic["_meta"]["actionable"] is False
    assert diagnostic["_meta"]["commission_status"] == "unknown"
    assert "EURUSD" not in diagnostic
    assert diagnostic["_meta"]["spread_only"]["EURUSD"] == 1.2
    assert "DIAGNOSTIC ONLY" in (out / "summary.md").read_text()


def test_unverified_clock_is_diagnostic_only(tmp_path: Path) -> None:
    broker_dir = _write_export(tmp_path / "exports")
    payload, extra = bcr.compute_broker_costs(
        broker_dir, clock_rules_path=_write_clock_rules(tmp_path, status="unverified")
    )
    assert payload["_meta"]["actionable"] is False
    assert payload["_meta"]["diagnostic_reason"] == "clock_unverified"
    assert "EURUSD" not in payload
    assert extra["actionable"] is False


def test_zero_commission_with_deals_is_actionable(tmp_path: Path) -> None:
    broker_dir = _write_export(tmp_path / "exports", commission=0.0, source="deals")
    payload, _ = bcr.compute_broker_costs(broker_dir, clock_rules_path=_write_clock_rules(tmp_path))
    assert payload["_meta"]["actionable"] is True
    assert payload["_meta"]["commission_status"] == "verified_zero"
    assert payload["EURUSD"] == 1.2


def test_round_trip_basis_uses_multiplier_one(tmp_path: Path) -> None:
    broker_dir = _write_export(
        tmp_path / "exports", commission=2.5, source="deals", basis="round_trip", multiplier=1
    )
    payload, _ = bcr.compute_broker_costs(broker_dir, clock_rules_path=_write_clock_rules(tmp_path))
    assert payload["_meta"]["commission_basis"] == "round_trip"
    assert payload["EURUSD"] == 1.45  # 1.2 + 1 * (2.5/10)


def test_ambiguous_commission_basis_is_diagnostic(tmp_path: Path) -> None:
    broker_dir = _write_export(
        tmp_path / "exports", commission=2.5, source="deals", basis="mixed", multiplier=0
    )
    payload, extra = bcr.compute_broker_costs(
        broker_dir, clock_rules_path=_write_clock_rules(tmp_path)
    )
    assert payload["_meta"]["actionable"] is False
    assert payload["_meta"]["diagnostic_reason"] == "commission_basis_ambiguous"
    assert extra["actionable"] is False


def test_override_commission_requires_evidence_and_usd(tmp_path: Path) -> None:
    rules = _write_clock_rules(tmp_path)
    broker_dir = _write_export(tmp_path / "exports", commission=2.0, source="override")
    payload, _ = bcr.compute_broker_costs(broker_dir, clock_rules_path=rules)
    assert payload["_meta"]["commission_status"] == "override"
    bad = _write_export(tmp_path / "exports", broker="eurbroker", currency="EUR")
    with pytest.raises(bcr.CostReportError, match="unsupported commission currency"):
        bcr.compute_broker_costs(bad, clock_rules_path=rules)


def test_report_transitions_remove_stale_actionable_output(tmp_path: Path) -> None:
    exports = tmp_path / "exports"
    out = tmp_path / "out"
    rules = _write_clock_rules(tmp_path)
    args = ["--exports-dir", str(exports), "--out-dir", str(out), "--clock-rules", str(rules)]

    _write_export(exports)
    assert bcr.main(args) == 0
    assert (out / "vantage.json").exists()

    _write_export(exports, commission=None, source=None)
    assert bcr.main(args) == 0
    assert not (out / "vantage.json").exists()
    assert (out / "vantage.diagnostic.json").exists()

    _write_export(exports)
    assert bcr.main(args) == 0
    assert (out / "vantage.json").exists()
    assert not (out / "vantage.diagnostic.json").exists()


def test_failed_generation_preserves_previous_output(tmp_path: Path) -> None:
    exports = tmp_path / "exports"
    out = tmp_path / "out"
    rules = _write_clock_rules(tmp_path)
    args = ["--exports-dir", str(exports), "--out-dir", str(out), "--clock-rules", str(rules)]
    _write_export(exports)
    assert bcr.main(args) == 0
    before = (out / "vantage.json").read_text()

    csv_path = next((exports / "vantage").glob("tick_spreads_*.csv"))
    csv_path.write_text(csv_path.read_text(encoding="utf-8") + "\n", encoding="utf-8")
    assert bcr.main(args) == 1
    assert (out / "vantage.json").read_text() == before
    assert not list(out.parent.glob(".out.staging-*"))


def test_missing_conversion_pair_raises(tmp_path: Path) -> None:
    rows = ["EURGBP,EURGBP,2,8,50,0.8500,6.0,6.0,9.0,0.6,0.6,0.9,5,0.00001,100000"]
    hist = ["EURGBP,EURGBP,2,8,6.0,0.6,50"]
    broker_dir = _write_export(tmp_path / "exports", csv_rows=rows, hist_rows=hist, commission=2.5)
    with pytest.raises(bcr.CostReportError, match="GBPUSD"):
        bcr.compute_broker_costs(broker_dir, clock_rules_path=_write_clock_rules(tmp_path))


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
            "--clock-rules",
            str(_write_clock_rules(tmp_path)),
        ]
    )
    assert code == 0
    payload = json.loads((out / "vantage.json").read_text())
    assert payload["EURUSD"] == 1.7
    summary = (out / "summary.md").read_text()
    assert "## vantage" in summary
    assert "| EURUSD |" in summary


def test_malformed_csv_returns_one(tmp_path: Path, capsys: pytest.CaptureFixture[str]) -> None:
    rows = ["EURUSD,EURUSD,1,1,100,bad,1,1,1,0.1,0.1,0.1,5,0.00001,100000"]
    exports = tmp_path / "exports"
    _write_export(exports, csv_rows=rows)
    code = bcr.main(
        [
            "--exports-dir",
            str(exports),
            "--out-dir",
            str(tmp_path / "out"),
            "--clock-rules",
            str(_write_clock_rules(tmp_path)),
        ]
    )
    assert code == 1
    assert "error:" in capsys.readouterr().err


def test_invalid_daily_coverage_rejected(tmp_path: Path) -> None:
    broker_dir = _write_export(
        tmp_path / "exports",
        manifest_overrides={
            "daily_coverage": [{"symbol": "EURUSD", "date": "2026.01.01", "status": "failed"}]
        },
    )
    with pytest.raises(bcr.CostReportError, match="daily_coverage bad status"):
        bcr.compute_broker_costs(broker_dir, clock_rules_path=_write_clock_rules(tmp_path))


# A09-A14 acceptance regressions.
def test_a09_report_generation_preserves_unrelated_output_files(tmp_path: Path) -> None:
    exports = tmp_path / "exports"
    out = tmp_path / "out"
    out.mkdir()
    notes = out / "operator-notes.txt"
    notes.write_text("keep me\n", encoding="utf-8")
    nested = out / "operator-dir"
    nested.mkdir()
    (nested / "keep.txt").write_text("nested\n", encoding="utf-8")
    generations = out / ".generations"
    generations.mkdir()
    gen_note = generations / "operator-notes.txt"
    gen_note.write_text("keep generations note\n", encoding="utf-8")
    gen_dir = generations / "operator-dir"
    gen_dir.mkdir()
    (gen_dir / "keep.txt").write_text("keep generations dir\n", encoding="utf-8")
    _write_export(exports)
    rules = _write_clock_rules(tmp_path)
    assert (
        bcr.main(
            ["--exports-dir", str(exports), "--out-dir", str(out), "--clock-rules", str(rules)]
        )
        == 0
    )
    assert notes.read_text(encoding="utf-8") == "keep me\n"
    assert (nested / "keep.txt").read_text(encoding="utf-8") == "nested\n"
    assert gen_note.read_text(encoding="utf-8") == "keep generations note\n"
    assert (gen_dir / "keep.txt").read_text(encoding="utf-8") == "keep generations dir\n"
    assert (out / "vantage.json").is_symlink()
    assert (out / "vantage.json").read_text(encoding="utf-8")


def test_a10_overlapping_input_and_output_dirs_rejected(tmp_path: Path) -> None:
    exports = tmp_path / "exports"
    _write_export(exports)
    rules = _write_clock_rules(tmp_path)
    before = sorted(p.relative_to(exports).as_posix() for p in exports.rglob("*"))
    for out in (exports, exports / "nested-out", tmp_path):
        code = bcr.main(
            ["--exports-dir", str(exports), "--out-dir", str(out), "--clock-rules", str(rules)]
        )
        assert code == 1, out
    after = sorted(p.relative_to(exports).as_posix() for p in exports.rglob("*"))
    assert before == after
    assert (exports / "vantage" / "tick_spreads_complete.json").is_file()


def test_a11_interrupted_publication_preserves_last_complete_generation(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    exports = tmp_path / "exports"
    out = tmp_path / "out"
    rules = _write_clock_rules(tmp_path)
    _write_export(exports)
    assert (
        bcr.main(
            ["--exports-dir", str(exports), "--out-dir", str(out), "--clock-rules", str(rules)]
        )
        == 0
    )
    old_json = (out / "vantage.json").read_text(encoding="utf-8")
    old_summary = (out / "summary.md").read_text(encoding="utf-8")

    _write_export(exports, commission=3.5, source="deals")

    def fail_swap(generations: Path, generation_name: str) -> None:
        raise OSError("simulated crash before pointer swap")

    monkeypatch.setattr(bcr, "_swap_current_pointer", fail_swap)
    with pytest.raises(OSError, match="simulated crash"):
        bcr.write_reports(exports, out, clock_rules_path=rules)
    assert (out / "vantage.json").read_text(encoding="utf-8") == old_json
    assert (out / "summary.md").read_text(encoding="utf-8") == old_summary
    assert not list((out / ".generations").glob(".staging-*"))
    # Pointer still targets the previous complete generation.
    assert (out / ".generations" / "current").is_symlink()
    assert (out / ".generations" / "current" / "vantage.json").read_text(
        encoding="utf-8"
    ) == old_json


@pytest.mark.parametrize(
    ("kwargs", "reason"),
    [
        ({"base_tz": "Asia/Tokyo"}, "clock_rule_mismatch"),
        ({"evidence": None}, "clock_evidence_missing"),
        ({"rule_version": 2}, "clock_version_mismatch"),
        ({"broker": "other-broker"}, "clock_broker_mismatch"),
        ({"base_tz": "Not/A_Zone"}, "clock_invalid_timezone"),
        ({"offset_hours": 8}, "clock_rule_mismatch"),
    ],
)
def test_a12_a14_contradictory_clock_config_blocks_actionable(
    tmp_path: Path, kwargs: dict, reason: str
) -> None:
    broker_dir = _write_export(tmp_path / "exports")
    rules = _write_clock_rules(tmp_path, **kwargs)
    payload, extra = bcr.compute_broker_costs(broker_dir, clock_rules_path=rules)
    assert payload["_meta"]["actionable"] is False
    assert payload["_meta"]["diagnostic_reason"] == reason
    assert extra["actionable"] is False
    assert "EURUSD" not in payload


def test_a13_verified_clock_requires_evidence_and_manifest_match(tmp_path: Path) -> None:
    exports = tmp_path / "exports"
    _write_export(exports)
    rules = _write_clock_rules(tmp_path, evidence="")
    out = tmp_path / "out"
    assert (
        bcr.main(
            ["--exports-dir", str(exports), "--out-dir", str(out), "--clock-rules", str(rules)]
        )
        == 0
    )
    assert not (out / "vantage.json").exists()
    diagnostic = json.loads((out / "vantage.diagnostic.json").read_text())
    assert diagnostic["_meta"]["diagnostic_reason"] == "clock_evidence_missing"


def test_unmanaged_or_symlinked_generation_rejected_and_preserved(tmp_path: Path) -> None:
    exports = tmp_path / "exports"
    _write_export(exports)
    rules = _write_clock_rules(tmp_path)
    out = tmp_path / "out"
    generations = out / ".generations"
    generations.mkdir(parents=True)

    # Unmanaged directory that merely looks like a generation.
    fake_gen = generations / ("gen-" + "a" * 32)
    fake_gen.mkdir()
    (fake_gen / "keep.txt").write_text("operator data\n", encoding="utf-8")
    assert (
        bcr.main(
            ["--exports-dir", str(exports), "--out-dir", str(out), "--clock-rules", str(rules)]
        )
        == 1
    )
    assert (fake_gen / "keep.txt").read_text(encoding="utf-8") == "operator data\n"
    assert not (out / "vantage.json").exists()

    # Symlinked generation-looking entry must also be rejected, not followed/deleted.
    fake_gen.rename(tmp_path / "held")
    target = tmp_path / "target-gen"
    target.mkdir()
    (target / "keep.txt").write_text("target\n", encoding="utf-8")
    (generations / ("gen-" + "b" * 32)).symlink_to(target)
    assert (
        bcr.main(
            ["--exports-dir", str(exports), "--out-dir", str(out), "--clock-rules", str(rules)]
        )
        == 1
    )
    assert (target / "keep.txt").read_text(encoding="utf-8") == "target\n"


def test_concurrent_publishers_are_serialized(tmp_path: Path) -> None:
    import threading

    exports = tmp_path / "exports"
    _write_export(exports)
    rules = _write_clock_rules(tmp_path)
    out = tmp_path / "out"
    errors: list[BaseException] = []
    barrier = threading.Barrier(2)

    def publish() -> None:
        try:
            barrier.wait(timeout=5)
            bcr.write_reports(exports, out, clock_rules_path=rules)
        except BaseException as exc:  # pragma: no cover - failure path assertion
            errors.append(exc)

    threads = [threading.Thread(target=publish) for _ in range(2)]
    for t in threads:
        t.start()
    for t in threads:
        t.join(timeout=15)
    assert not errors, errors
    assert all(not t.is_alive() for t in threads)
    generations = out / ".generations"
    gen_dirs = [
        p
        for p in generations.iterdir()
        if p.name.startswith(bcr.GENERATION_PREFIX) and p.is_dir() and not p.is_symlink()
    ]
    assert len(gen_dirs) == 1, gen_dirs
    assert (out / "vantage.json").is_symlink()
    json.loads((out / "vantage.json").read_text(encoding="utf-8"))
    assert (out / "summary.md").is_file()


def test_interrupted_cleanup_recovers_on_next_run(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    exports = tmp_path / "exports"
    _write_export(exports)
    rules = _write_clock_rules(tmp_path)
    out = tmp_path / "out"
    bcr.write_reports(exports, out, clock_rules_path=rules)
    generations = out / ".generations"
    old_gens = [
        p
        for p in generations.iterdir()
        if p.name.startswith(bcr.GENERATION_PREFIX) and p.is_dir() and not p.is_symlink()
    ]
    assert len(old_gens) == 1
    old_gen = old_gens[0]
    # Add an extra file so partial deletion is observable.
    (old_gen / "partial.txt").write_text("partial\n", encoding="utf-8")

    real_remove = bcr._remove_owned_generation
    calls = {"n": 0}

    def interrupted_remove(path: Path, *, staging: bool = False) -> None:
        calls["n"] += 1
        if calls["n"] == 1:
            # Simulate interruption after deleting one child but before metadata.
            (path / "partial.txt").unlink()
            raise OSError("simulated interrupted cleanup")
        real_remove(path, staging=staging)

    monkeypatch.setattr(bcr, "_remove_owned_generation", interrupted_remove)
    with pytest.raises(OSError, match="simulated interrupted cleanup"):
        bcr.write_reports(exports, out, clock_rules_path=rules)
    # New generation is already current and complete; old owned gen remains.
    assert (out / "vantage.json").is_symlink()
    assert old_gen.is_dir()
    assert (old_gen / bcr.GENERATION_OWNER_FILENAME).is_file()

    monkeypatch.setattr(bcr, "_remove_owned_generation", real_remove)
    bcr.write_reports(exports, out, clock_rules_path=rules)
    remaining = [
        p
        for p in generations.iterdir()
        if p.name.startswith(bcr.GENERATION_PREFIX) and p.is_dir() and not p.is_symlink()
    ]
    assert len(remaining) == 1
    assert not old_gen.exists()
    json.loads((out / "vantage.json").read_text(encoding="utf-8"))


def test_r09_interrupted_cleanup_after_marker_deletion_recovers(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    exports = tmp_path / "exports"
    _write_export(exports)
    rules = _write_clock_rules(tmp_path)
    out = tmp_path / "out"
    bcr.write_reports(exports, out, clock_rules_path=rules)
    generations = out / ".generations"

    real_delete = bcr._delete_retired_entry
    calls = {"n": 0}

    def interrupted_delete(path: Path, record: dict | None = None) -> None:
        calls["n"] += 1
        if calls["n"] == 1:
            # Simulate interruption after the ownership marker was removed.
            metadata = path / bcr.GENERATION_OWNER_FILENAME
            if metadata.exists():
                metadata.unlink()
            raise OSError("simulated interruption after marker deletion")
        assert record is not None
        real_delete(path, record)

    monkeypatch.setattr(bcr, "_delete_retired_entry", interrupted_delete)
    with pytest.raises(OSError, match="simulated interruption after marker deletion"):
        bcr.write_reports(exports, out, clock_rules_path=rules)
    retired_root = generations / bcr.RETIRED_DIRNAME
    assert any(p.is_dir() for p in retired_root.iterdir()), "retired tree retained after crash"
    assert any(p.name.startswith(bcr.RETIREMENT_RECORD_PREFIX) for p in retired_root.iterdir()), (
        "durable retirement record retained after crash"
    )
    # The last complete generation is still published.
    json.loads((out / "vantage.json").read_text(encoding="utf-8"))

    unowned = retired_root / "gen-operator"
    unowned.mkdir()
    (unowned / "notes.txt").write_text("keep\n", encoding="utf-8")
    monkeypatch.setattr(bcr, "_delete_retired_entry", real_delete)
    # The very next publication must recover rather than reject the leftover.
    bcr.write_reports(exports, out, clock_rules_path=rules)
    assert (unowned / "notes.txt").read_text(encoding="utf-8") == "keep\n"
    assert not any(
        p.name.startswith(bcr.RETIREMENT_RECORD_PREFIX) for p in retired_root.iterdir()
    ), "retirement record removed after recovery"
    for p in retired_root.iterdir():
        if p.name.startswith(bcr.RETIRED_ENTRY_PREFIX):
            assert not p.exists()
    remaining = [
        p
        for p in generations.iterdir()
        if p.name.startswith(bcr.GENERATION_PREFIX) and p.is_dir() and not p.is_symlink()
    ]
    assert len(remaining) == 1
    json.loads((out / "vantage.json").read_text(encoding="utf-8"))


def test_r10_unmanaged_empty_generation_directory_preserved_and_rejected(
    tmp_path: Path,
) -> None:
    exports = tmp_path / "exports"
    _write_export(exports)
    rules = _write_clock_rules(tmp_path)
    out = tmp_path / "out"
    generations = out / ".generations"
    generations.mkdir(parents=True)
    empty_operator_dir = generations / ("gen-" + "c" * 32)
    empty_operator_dir.mkdir()
    assert (
        bcr.main(
            ["--exports-dir", str(exports), "--out-dir", str(out), "--clock-rules", str(rules)]
        )
        == 1
    )
    assert empty_operator_dir.is_dir(), "unmanaged empty generation directory must be preserved"
    assert not (out / "vantage.json").exists()


def test_r17_unowned_retirement_entries_survive_publication(tmp_path: Path) -> None:
    exports = tmp_path / "exports"
    _write_export(exports)
    rules = _write_clock_rules(tmp_path)
    out = tmp_path / "out"
    bcr.write_reports(exports, out, clock_rules_path=rules)
    retired = out / ".generations" / bcr.RETIRED_DIRNAME
    retired.mkdir(parents=True, exist_ok=True)

    unowned_dir = retired / "gen-operator"
    unowned_dir.mkdir()
    (unowned_dir / "notes.txt").write_text("keep\n", encoding="utf-8")
    fake_retired = retired / (bcr.RETIRED_ENTRY_PREFIX + "a" * 32)
    fake_retired.mkdir()
    (fake_retired / "notes.txt").write_text("keep too\n", encoding="utf-8")
    bad_record = retired / (bcr.RETIREMENT_RECORD_PREFIX + "b" * 32 + bcr.RETIREMENT_RECORD_SUFFIX)
    bad_record.write_text('{"owner": "someone-else"}\n', encoding="utf-8")

    bcr.write_reports(exports, out, clock_rules_path=rules)
    assert (unowned_dir / "notes.txt").read_text(encoding="utf-8") == "keep\n"
    assert (fake_retired / "notes.txt").read_text(encoding="utf-8") == "keep too\n"
    assert bad_record.is_file(), "invalid retirement record is preserved, not trusted"


def test_r18_interrupted_retirement_recovers_from_durable_record(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    exports = tmp_path / "exports"
    _write_export(exports)
    rules = _write_clock_rules(tmp_path)
    out = tmp_path / "out"
    bcr.write_reports(exports, out, clock_rules_path=rules)
    generations = out / ".generations"
    old_gen = next(
        p for p in generations.iterdir() if p.name.startswith(bcr.GENERATION_PREFIX) and p.is_dir()
    )

    real_rename = bcr.os.rename

    def crash_before_rename(src: Path, dst: Path) -> None:
        if Path(src) == old_gen:
            raise OSError("simulated crash after retirement record, before rename")
        real_rename(src, dst)

    monkeypatch.setattr(bcr.os, "rename", crash_before_rename)
    with pytest.raises(OSError, match="simulated crash after retirement record"):
        bcr.write_reports(exports, out, clock_rules_path=rules)
    retired = generations / bcr.RETIRED_DIRNAME
    assert old_gen.is_dir(), "source generation still present after crash"
    assert any(p.name.startswith(bcr.RETIREMENT_RECORD_PREFIX) for p in retired.iterdir()), (
        "durable retirement record exists"
    )

    monkeypatch.setattr(bcr.os, "rename", real_rename)
    bcr.write_reports(exports, out, clock_rules_path=rules)
    assert not old_gen.exists(), "owned obsolete generation retired after recovery"
    assert not any(p.name.startswith(bcr.RETIREMENT_RECORD_PREFIX) for p in retired.iterdir()), (
        "retirement record consumed"
    )
    json.loads((out / "vantage.json").read_text(encoding="utf-8"))


def test_r18b_ambiguous_retirement_preserves_source_and_destination(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    exports = tmp_path / "exports"
    _write_export(exports)
    rules = _write_clock_rules(tmp_path)
    out = tmp_path / "out"
    bcr.write_reports(exports, out, clock_rules_path=rules)
    generations = out / ".generations"
    old_gen = next(
        p for p in generations.iterdir() if p.name.startswith(bcr.GENERATION_PREFIX) and p.is_dir()
    )

    real_rename = bcr.os.rename

    def crash_before_rename(src: Path, dst: Path) -> None:
        if Path(src) == old_gen:
            raise OSError("simulated crash after retirement record, before rename")
        real_rename(src, dst)

    monkeypatch.setattr(bcr.os, "rename", crash_before_rename)
    with pytest.raises(OSError, match="simulated crash after retirement record"):
        bcr.write_reports(exports, out, clock_rules_path=rules)

    retired = generations / bcr.RETIRED_DIRNAME
    record_path = next(
        p for p in retired.iterdir() if p.name.startswith(bcr.RETIREMENT_RECORD_PREFIX)
    )
    record = json.loads(record_path.read_text(encoding="utf-8"))
    unrelated = retired / str(record["retired_name"])
    unrelated.mkdir()
    (unrelated / "notes.txt").write_text("keep\n", encoding="utf-8")

    monkeypatch.setattr(bcr.os, "rename", real_rename)
    with pytest.raises(bcr.CostReportError, match="ambiguous retirement"):
        bcr.write_reports(exports, out, clock_rules_path=rules)
    assert old_gen.is_dir(), "ambiguous recovery preserves the source generation"
    assert (unrelated / "notes.txt").read_text(encoding="utf-8") == "keep\n"
    assert record_path.is_file(), "ambiguous recovery preserves the durable record"

    shutil.rmtree(unrelated)
    bcr.write_reports(exports, out, clock_rules_path=rules)
    assert not old_gen.exists(), "owned source retired after ambiguity is removed"
    assert not record_path.exists(), "retirement record consumed after recovery"
    json.loads((out / "vantage.json").read_text(encoding="utf-8"))


def test_r18c_replacement_retirement_directory_rejected(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    exports = tmp_path / "exports"
    _write_export(exports)
    rules = _write_clock_rules(tmp_path)
    out = tmp_path / "out"
    bcr.write_reports(exports, out, clock_rules_path=rules)
    generations = out / ".generations"
    old_gen = next(
        p for p in generations.iterdir() if p.name.startswith(bcr.GENERATION_PREFIX) and p.is_dir()
    )

    real_rename = bcr.os.rename

    def crash_before_rename(src: Path, dst: Path) -> None:
        if Path(src) == old_gen:
            raise OSError("simulated crash after retirement record, before rename")
        real_rename(src, dst)

    monkeypatch.setattr(bcr.os, "rename", crash_before_rename)
    with pytest.raises(OSError, match="simulated crash after retirement record"):
        bcr.write_reports(exports, out, clock_rules_path=rules)

    retired = generations / bcr.RETIRED_DIRNAME
    record_path = next(
        p for p in retired.iterdir() if p.name.startswith(bcr.RETIREMENT_RECORD_PREFIX)
    )
    record = json.loads(record_path.read_text(encoding="utf-8"))
    shutil.rmtree(old_gen)
    unrelated = retired / str(record["retired_name"])
    unrelated.mkdir()
    (unrelated / "notes.txt").write_text("keep\n", encoding="utf-8")

    monkeypatch.setattr(bcr.os, "rename", real_rename)
    with pytest.raises(bcr.CostReportError, match="identity mismatch"):
        bcr.write_reports(exports, out, clock_rules_path=rules)
    assert (unrelated / "notes.txt").read_text(encoding="utf-8") == "keep\n"
    assert record_path.is_file(), "identity mismatch preserves the durable record"

    shutil.rmtree(unrelated)
    bcr.write_reports(exports, out, clock_rules_path=rules)
    assert not record_path.exists(), "retirement record consumed after cleanup"
    json.loads((out / "vantage.json").read_text(encoding="utf-8"))
