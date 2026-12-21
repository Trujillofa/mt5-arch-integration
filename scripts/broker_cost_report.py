#!/usr/bin/env python3
"""Offline all-in broker cost report from ExportTickSpreads exports.

Reads ``results/broker_costs/exports/<broker>/`` (CSV + tick_spreads_complete.json,
optionally the histogram CSV), verifies manifest schema/version/checksums/coverage,
takes the pooled spread distribution in Session Momentum entry windows
(UTC 01-03, 08-10, 13-15), adds 2 x measured commission per side converted from
USD/lot to pips via pip value per lot, and writes:

- ``results/broker_costs/<date>/<broker>.json`` (actionable CT-2: pair -> round-turn pips + _meta)
- ``results/broker_costs/<date>/<broker>.diagnostic.json`` (spread-only, non-actionable)
- ``results/broker_costs/<date>/summary.md``

Unknown commission never produces an actionable CT-2 file. Read-only/offline:
no MT5 connection, no orders.
"""

from __future__ import annotations

import argparse
import csv
import hashlib
import json
import math
import sys
from collections import defaultdict
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

REPO_ROOT = Path(__file__).resolve().parents[1]
DEFAULT_EXPORTS_DIR = REPO_ROOT / "results" / "broker_costs" / "exports"
DEFAULT_OUT_ROOT = REPO_ROOT / "results" / "broker_costs"

ENTRY_HOURS_UTC: tuple[int, ...] = (1, 2, 8, 9, 13, 14)
ENTRY_WINDOW_LABEL = "UTC 01-03, 08-10, 13-15"
EXPECTED_SCHEMA_VERSION = 1
EXPECTED_EXPORTER_VERSION = "1.0.0"
EXPECTED_CLOCK_RULE = "America/New_York+7h"

REQUIRED_COLUMNS: tuple[str, ...] = (
    "symbol",
    "broker_symbol",
    "weekday",
    "utc_hour",
    "tick_count",
    "mean_bid",
    "mean_spread_points",
    "median_spread_points",
    "p90_spread_points",
    "mean_spread_pips",
    "median_spread_pips",
    "p90_spread_pips",
    "digits",
    "point",
    "contract_size",
)

HIST_COLUMNS: tuple[str, ...] = (
    "symbol",
    "broker_symbol",
    "weekday",
    "utc_hour",
    "spread_bin_points",
    "spread_bin_pips",
    "count",
)


class CostReportError(RuntimeError):
    """Malformed export or missing conversion/commission evidence."""


def pip_points_for_digits(digits: int) -> float:
    """Pip size in points: 10 points on 5/3-digit quotes, 1 point otherwise."""
    return 10.0 if digits in (3, 5) else 1.0


def weighted_median(pairs: list[tuple[float, float]]) -> float:
    """Weighted median of (value, weight); weights must be > 0."""
    items = sorted((float(v), float(w)) for v, w in pairs if float(w) > 0.0)
    if not items:
        raise CostReportError("weighted_median of empty/zero-weight series")
    total = sum(w for _, w in items)
    half = total / 2.0
    cumulative = 0.0
    for value, weight in items:
        cumulative += weight
        if cumulative >= half:
            return value
    return items[-1][0]


def pooled_histogram_median(hist_pairs: list[tuple[float, int]]) -> float:
    """Exact median from a frequency distribution of (value, count)."""
    items = sorted((float(v), int(c)) for v, c in hist_pairs if int(c) > 0)
    if not items:
        raise CostReportError("empty histogram")
    total = sum(c for _, c in items)

    def _value_at_rank(rank: int) -> float:
        cum = 0
        for value, count in items:
            cum += count
            if cum > rank:
                return value
        return items[-1][0]

    if total % 2 == 1:
        return _value_at_rank(total // 2)
    return (_value_at_rank(total // 2 - 1) + _value_at_rank(total // 2)) / 2.0


def _parse_float(row: dict[str, str], field: str, line: int) -> float:
    raw = (row.get(field) or "").strip()
    try:
        value = float(raw)
    except ValueError as exc:
        raise CostReportError(f"line {line}: invalid {field}={raw!r}") from exc
    if not math.isfinite(value):
        raise CostReportError(f"line {line}: non-finite {field}={raw!r}")
    return value


def _parse_int(row: dict[str, str], field: str, line: int) -> int:
    raw = (row.get(field) or "").strip()
    try:
        value = int(raw)
    except ValueError as exc:
        raise CostReportError(f"line {line}: invalid {field}={raw!r}") from exc
    return value


def load_tick_spread_csv(path: Path) -> list[dict[str, Any]]:
    """Load one exporter CSV with strict column/value validation."""
    rows: list[dict[str, Any]] = []
    with path.open("r", encoding="utf-8-sig", newline="") as handle:
        reader = csv.DictReader(handle)
        if reader.fieldnames is None:
            raise CostReportError(f"{path}: empty CSV")
        missing = [c for c in REQUIRED_COLUMNS if c not in reader.fieldnames]
        if missing:
            raise CostReportError(f"{path}: missing columns {missing}")
        for raw in reader:
            line = reader.line_num
            if not raw or not any((v or "").strip() for v in raw.values()):
                continue
            row = {
                "symbol": (raw.get("symbol") or "").strip().upper(),
                "broker_symbol": (raw.get("broker_symbol") or "").strip(),
                "weekday": _parse_int(raw, "weekday", line),
                "utc_hour": _parse_int(raw, "utc_hour", line),
                "tick_count": _parse_int(raw, "tick_count", line),
                "mean_bid": _parse_float(raw, "mean_bid", line),
                "mean_spread_pips": _parse_float(raw, "mean_spread_pips", line),
                "median_spread_pips": _parse_float(raw, "median_spread_pips", line),
                "p90_spread_pips": _parse_float(raw, "p90_spread_pips", line),
                "digits": _parse_int(raw, "digits", line),
                "point": _parse_float(raw, "point", line),
                "contract_size": _parse_float(raw, "contract_size", line),
            }
            if not row["symbol"]:
                raise CostReportError(f"line {line}: empty symbol")
            if row["utc_hour"] < 0 or row["utc_hour"] > 23:
                raise CostReportError(f"line {line}: invalid utc_hour {row['utc_hour']}")
            if row["weekday"] < 1 or row["weekday"] > 7:
                raise CostReportError(f"line {line}: invalid weekday {row['weekday']}")
            if row["tick_count"] < 0:
                raise CostReportError(f"line {line}: negative tick_count")
            if row["point"] <= 0 or row["contract_size"] <= 0 or row["digits"] < 0:
                raise CostReportError(f"line {line}: invalid contract metadata")
            rows.append(row)
    return rows


def load_histogram_csv(path: Path) -> list[dict[str, Any]]:
    rows: list[dict[str, Any]] = []
    with path.open("r", encoding="utf-8-sig", newline="") as handle:
        reader = csv.DictReader(handle)
        if reader.fieldnames is None:
            raise CostReportError(f"{path}: empty histogram CSV")
        missing = [c for c in HIST_COLUMNS if c not in reader.fieldnames]
        if missing:
            raise CostReportError(f"{path}: missing histogram columns {missing}")
        for raw in reader:
            line = reader.line_num
            if not raw or not any((v or "").strip() for v in raw.values()):
                continue
            row = {
                "symbol": (raw.get("symbol") or "").strip().upper(),
                "weekday": _parse_int(raw, "weekday", line),
                "utc_hour": _parse_int(raw, "utc_hour", line),
                "spread_bin_pips": _parse_float(raw, "spread_bin_pips", line),
                "count": _parse_int(raw, "count", line),
            }
            if row["utc_hour"] < 0 or row["utc_hour"] > 23:
                raise CostReportError(f"line {line}: invalid utc_hour")
            if row["count"] < 0:
                raise CostReportError(f"line {line}: negative histogram count")
            rows.append(row)
    return rows


def _sha256(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def _verify_manifest_export(broker_dir: Path) -> tuple[dict[str, Any], list[dict[str, Any]], list[dict[str, Any]] | None]:
    manifest_path = broker_dir / "tick_spreads_complete.json"
    if not manifest_path.is_file():
        raise CostReportError(f"{broker_dir}: missing tick_spreads_complete.json")
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    if manifest.get("schema_version") != EXPECTED_SCHEMA_VERSION:
        raise CostReportError(f"{broker_dir}: unsupported schema_version {manifest.get('schema_version')!r}")
    if manifest.get("exporter_version") != EXPECTED_EXPORTER_VERSION:
        raise CostReportError(f"{broker_dir}: exporter_version mismatch {manifest.get('exporter_version')!r}")
    if manifest.get("clock_rule") != EXPECTED_CLOCK_RULE:
        raise CostReportError(f"{broker_dir}: clock_rule mismatch {manifest.get('clock_rule')!r}")
    if manifest.get("clock_rule_version") != 1:
        raise CostReportError(f"{broker_dir}: clock_rule_version mismatch")
    if manifest.get("ok") is not True:
        raise CostReportError(f"{broker_dir}: completion ok != true")
    for key in ("copy_errors", "failed_days", "weekday_zero_days"):
        if manifest.get(key, 0) != 0:
            raise CostReportError(f"{broker_dir}: incomplete export {key}={manifest.get(key)!r}")
    if manifest.get("symbols_skipped"):
        raise CostReportError(f"{broker_dir}: skipped symbols {manifest.get('symbols_skipped')!r}")
    coverage = manifest.get("coverage")
    if not isinstance(coverage, list) or not coverage:
        raise CostReportError(f"{broker_dir}: missing coverage table")
    for entry in coverage:
        if not isinstance(entry, dict) or not entry.get("eligible"):
            raise CostReportError(f"{broker_dir}: ineligible coverage entry {entry!r}")
        if int(entry.get("failed_days", 0)) != 0 or int(entry.get("weekday_zero_days", 0)) != 0:
            raise CostReportError(f"{broker_dir}: coverage gap in {entry.get('symbol')!r}")

    csv_name = str(manifest.get("csv_file") or "").strip()
    if not csv_name:
        raise CostReportError(f"{broker_dir}: manifest csv_file missing")
    csv_path = broker_dir / Path(csv_name).name
    if not csv_path.is_file():
        raise CostReportError(f"{broker_dir}: missing CSV {csv_path.name}")
    actual_sha = _sha256(csv_path)
    if manifest.get("csv_sha256") != actual_sha:
        raise CostReportError(f"{broker_dir}: csv_sha256 mismatch (CSV modified after export)")
    rows = load_tick_spread_csv(csv_path)
    expected_rows = manifest.get("rows")
    if not isinstance(expected_rows, int) or len(rows) != expected_rows:
        raise CostReportError(
            f"{broker_dir}: row count mismatch csv={len(rows)} manifest={expected_rows!r}"
        )

    hist_rows: list[dict[str, Any]] | None = None
    hist_name = str(manifest.get("hist_file") or "").strip()
    if hist_name:
        hist_path = broker_dir / Path(hist_name).name
        if not hist_path.is_file():
            raise CostReportError(f"{broker_dir}: missing histogram CSV {hist_path.name}")
        if manifest.get("hist_sha256") != _sha256(hist_path):
            raise CostReportError(f"{broker_dir}: hist_sha256 mismatch")
        hist_rows = load_histogram_csv(hist_path)
        expected_hist = manifest.get("hist_rows")
        if not isinstance(expected_hist, int) or len(hist_rows) != expected_hist:
            raise CostReportError(
                f"{broker_dir}: histogram row mismatch csv={len(hist_rows)} manifest={expected_hist!r}"
            )
    return manifest, rows, hist_rows


def _mean_bid_by_symbol(rows: list[dict[str, Any]]) -> dict[str, float]:
    sums: dict[str, float] = defaultdict(float)
    weights: dict[str, float] = defaultdict(float)
    for row in rows:
        if row["tick_count"] <= 0:
            continue
        symbol = row["symbol"]
        sums[symbol] += row["mean_bid"] * row["tick_count"]
        weights[symbol] += row["tick_count"]
    return {sym: sums[sym] / weights[sym] for sym in sums if weights[sym] > 0}


def pip_value_usd_per_lot(
    symbol: str, digits: int, point: float, contract_size: float, mean_bids: dict[str, float]
) -> float:
    """USD value of one pip for 1 standard lot, using exported mean bid levels."""
    pip_size = point * pip_points_for_digits(digits)
    quote_amount = contract_size * pip_size
    quote = symbol[-3:] if len(symbol) >= 6 else ""
    if quote == "USD":
        return quote_amount
    if quote in {"JPY", "CAD", "CHF"}:
        rate = mean_bids.get(f"USD{quote}")
        if not rate or rate <= 0.0:
            raise CostReportError(f"{symbol}: missing USD{quote} bid to convert pip value")
        return quote_amount / rate
    if quote in {"EUR", "GBP", "AUD", "NZD"}:
        rate = mean_bids.get(f"{quote}USD")
        if not rate or rate <= 0.0:
            raise CostReportError(f"{symbol}: missing {quote}USD bid to convert pip value")
        return quote_amount * rate
    raise CostReportError(f"{symbol}: unsupported quote currency {quote!r}")


def _resolve_commission(
    manifest: dict[str, Any], broker_dir: Path
) -> tuple[float | None, str | None, str]:
    """Return (commission_usd_per_lot_per_side, source, status)."""
    commission_usd = manifest.get("commission_usd_per_lot_per_side")
    source = manifest.get("commission_source")
    if commission_usd is None or source is None:
        return None, None, "unknown"
    if source not in ("deals", "override"):
        raise CostReportError(f"{broker_dir}: unsupported commission_source {source!r}")
    commission_usd = float(commission_usd)
    if not math.isfinite(commission_usd) or commission_usd < 0.0:
        raise CostReportError(f"{broker_dir}: invalid commission {commission_usd!r}")
    if manifest.get("commission_basis") != "per_side":
        raise CostReportError(f"{broker_dir}: commission_basis must be per_side")
    if manifest.get("commission_round_trip_multiplier") != 2:
        raise CostReportError(f"{broker_dir}: commission_round_trip_multiplier must be 2")
    if source == "deals":
        samples = manifest.get("commission_samples")
        if not isinstance(samples, int) or samples <= 0:
            raise CostReportError(f"{broker_dir}: deals commission with no samples")
    if source == "override":
        evidence = str(manifest.get("commission_override_evidence") or "").strip()
        if not evidence:
            raise CostReportError(f"{broker_dir}: override commission missing evidence")
    currency = str(
        manifest.get("commission_currency") or manifest.get("account_currency") or ""
    ).strip().upper()
    if currency != "USD":
        raise CostReportError(
            f"{broker_dir}: unsupported commission currency {currency!r}; only USD actionable"
        )
    status = "verified_zero" if commission_usd == 0.0 else (
        "measured" if source == "deals" else "override"
    )
    return commission_usd, source, status


def compute_broker_costs(
    broker_dir: Path, *, generated_at: str | None = None
) -> tuple[dict[str, Any], dict[str, Any]]:
    """Return (json_payload, extra_summary_data) for one broker export dir."""
    manifest, rows, hist_rows = _verify_manifest_export(broker_dir)
    broker = str(manifest.get("broker") or broker_dir.name).strip().lower()
    by_symbol: dict[str, list[dict[str, Any]]] = defaultdict(list)
    for row in rows:
        by_symbol[row["symbol"]].append(row)
    hist_by_symbol: dict[str, list[dict[str, Any]]] = defaultdict(list)
    for row in hist_rows or []:
        hist_by_symbol[row["symbol"]].append(row)

    mean_bids = _mean_bid_by_symbol(rows)
    commission_usd, commission_source, commission_status = _resolve_commission(
        manifest, broker_dir
    )
    actionable = commission_usd is not None

    payload: dict[str, Any] = {}
    spread_only: dict[str, float] = {}
    details: dict[str, Any] = {}
    for symbol in sorted(by_symbol):
        sym_rows = by_symbol[symbol]
        window_rows = [
            r for r in sym_rows if r["utc_hour"] in ENTRY_HOURS_UTC and r["tick_count"] > 0
        ]
        if not window_rows:
            details[symbol] = {"skipped": "no_sm_window_ticks"}
            continue
        hist_window = [
            h for h in hist_by_symbol.get(symbol, []) if h["utc_hour"] in ENTRY_HOURS_UTC
        ]
        if hist_window:
            spread_pips = pooled_histogram_median(
                [(h["spread_bin_pips"], h["count"]) for h in hist_window]
            )
            spread_method = "pooled_histogram_median"
        else:
            spread_pips = weighted_median(
                [(r["median_spread_pips"], r["tick_count"]) for r in window_rows]
            )
            spread_method = "weighted_hourly_median"
        first = sym_rows[0]
        commission_pips: float | None = None
        pip_value: float | None = None
        round_turn: float | None = None
        if actionable:
            assert commission_usd is not None
            pip_value = pip_value_usd_per_lot(
                symbol, first["digits"], first["point"], first["contract_size"], mean_bids
            )
            commission_pips = commission_usd / pip_value
            round_turn = spread_pips + 2.0 * commission_pips
            payload[symbol] = round(round_turn, 2)
        else:
            spread_only[symbol] = round(spread_pips, 2)
        details[symbol] = {
            "spread_pips": round(spread_pips, 4),
            "spread_method": spread_method,
            "commission_pips_per_side": (
                None if commission_pips is None else round(commission_pips, 4)
            ),
            "round_turn_pips": None if round_turn is None else round(round_turn, 4),
            "window_ticks": sum(r["tick_count"] for r in window_rows),
            "total_ticks": sum(r["tick_count"] for r in sym_rows),
        }

    if not details or all("skipped" in d for d in details.values()):
        raise CostReportError(f"{broker_dir}: no symbols with SM-window ticks")

    meta: dict[str, Any] = {
        "schema_version": EXPECTED_SCHEMA_VERSION,
        "broker": broker,
        "generated_utc": generated_at or datetime.now(UTC).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "actionable": actionable,
        "diagnostic_only": not actionable,
        "window": ENTRY_WINDOW_LABEL,
        "spread_stat": "pooled histogram median" if hist_rows is not None else "weighted hourly median",
        "n_ticks": sum(r["tick_count"] for r in rows if r["utc_hour"] in ENTRY_HOURS_UTC),
        "commission_usd_per_lot_per_side": commission_usd,
        "commission_source": commission_source,
        "commission_status": commission_status,
        "commission_samples": manifest.get("commission_samples"),
        "account_server": manifest.get("account_server"),
        "run_id": manifest.get("run_id"),
        "csv_sha256": manifest.get("csv_sha256"),
        "hist_sha256": manifest.get("hist_sha256"),
        "symbols": sorted(details.keys()),
    }
    if actionable:
        payload["_meta"] = meta
    else:
        meta["spread_only"] = spread_only
        payload = {"_meta": meta}
    extra = {
        "broker": broker,
        "details": details,
        "manifest": manifest,
        "actionable": actionable,
    }
    return payload, extra


def _fmt(value: float | None, digits: int = 3) -> str:
    return "—" if value is None else f"{value:.{digits}f}"


def write_reports(
    exports_dir: Path, out_dir: Path, *, generated_at: str | None = None
) -> list[Path]:
    if not exports_dir.is_dir():
        raise CostReportError(f"exports dir not found: {exports_dir}")
    broker_dirs = sorted(
        p
        for p in exports_dir.iterdir()
        if p.is_dir() and (p / "tick_spreads_complete.json").is_file()
    )
    if not broker_dirs:
        raise CostReportError(f"no broker exports under {exports_dir}")

    out_dir.mkdir(parents=True, exist_ok=True)
    written: list[Path] = []
    summary_lines = [
        "# Broker all-in cost report",
        "",
        f"- Generated: {generated_at or datetime.now(UTC).strftime('%Y-%m-%dT%H:%M:%SZ')}",
        f"- Entry windows: {ENTRY_WINDOW_LABEL}",
        "- Actionable round-turn pips = spread pips + 2 x measured commission per side",
        "",
    ]

    for broker_dir in broker_dirs:
        payload, extra = compute_broker_costs(broker_dir, generated_at=generated_at)
        meta = payload["_meta"]
        broker = meta["broker"]
        actionable = bool(meta.get("actionable"))
        json_path = out_dir / (f"{broker}.json" if actionable else f"{broker}.diagnostic.json")
        json_path.write_text(json.dumps(payload, indent=2, sort_keys=False) + "\n", encoding="utf-8")
        written.append(json_path)
        summary_lines += [
            f"## {broker}",
            "",
            f"- Status: {'ACTIONABLE' if actionable else 'DIAGNOSTIC ONLY (commission unknown)'}",
            f"- Account server: `{meta.get('account_server')}`",
            f"- Commission: {_fmt(meta.get('commission_usd_per_lot_per_side'), 4)} USD/lot/side "
            f"(status: {meta.get('commission_status')}, samples: {meta.get('commission_samples')})",
            f"- Spread stat: {meta.get('spread_stat')}",
            f"- Window ticks: {meta.get('n_ticks')}",
            "",
            "| Pair | Spread pips | Commission pp/side | Round-turn pips | Window ticks | Method |",
            "|------|-------------:|-------------------:|----------------:|-------------:|--------|",
        ]
        for symbol in sorted(extra["details"]):
            detail = extra["details"][symbol]
            if "skipped" in detail:
                continue
            summary_lines.append(
                f"| {symbol} | {_fmt(detail.get('spread_pips'), 3)} | "
                f"{_fmt(detail.get('commission_pips_per_side'), 3)} | "
                f"{_fmt(detail.get('round_turn_pips'), 2)} | {detail.get('window_ticks')} | "
                f"{detail.get('spread_method')} |"
            )
        summary_lines.append("")

    summary_path = out_dir / "summary.md"
    summary_path.write_text("\n".join(summary_lines) + "\n", encoding="utf-8")
    written.append(summary_path)
    return written


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--exports-dir", type=Path, default=DEFAULT_EXPORTS_DIR)
    parser.add_argument("--out-dir", type=Path, default=None)
    parser.add_argument("--date", default=None, help="Output date folder YYYY-MM-DD (UTC today default)")
    parser.add_argument("--generated-at", default=None, help="Override generated UTC timestamp")
    args = parser.parse_args(argv)
    date_tag = args.date or datetime.now(UTC).strftime("%Y-%m-%d")
    out_dir = args.out_dir or (DEFAULT_OUT_ROOT / date_tag)
    try:
        written = write_reports(args.exports_dir, out_dir, generated_at=args.generated_at)
    except (OSError, json.JSONDecodeError, CostReportError) as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 1
    for path in written:
        print(path)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
