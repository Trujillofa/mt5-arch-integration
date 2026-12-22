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
import contextlib
import csv
import fcntl
import hashlib
import json
import math
import os
import sys
import tempfile
import uuid
from collections import defaultdict
from datetime import UTC, datetime
from pathlib import Path
from typing import Any
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

REPO_ROOT = Path(__file__).resolve().parents[1]
DEFAULT_EXPORTS_DIR = REPO_ROOT / "results" / "broker_costs" / "exports"
DEFAULT_OUT_ROOT = REPO_ROOT / "results" / "broker_costs"

ENTRY_HOURS_UTC: tuple[int, ...] = (1, 2, 8, 9, 13, 14)
ENTRY_WINDOW_LABEL = "UTC 01-03, 08-10, 13-15"
EXPECTED_SCHEMA_VERSION = 1
EXPECTED_EXPORTER_VERSION = "1.0.0"
EXPECTED_CLOCK_RULE = "America/New_York+7h"
GENERATION_OWNER = "mt5_arch.broker_cost_report"
GENERATION_SCHEMA_VERSION = 1
GENERATION_OWNER_FILENAME = ".generation-owner.json"
GENERATION_PREFIX = "gen-"
STAGING_PREFIX = ".staging-"
RETIRED_DIRNAME = ".retired"
RETIREMENT_RECORD_PREFIX = ".retirement-"
RETIREMENT_RECORD_SUFFIX = ".json"
RETIRED_ENTRY_PREFIX = "retired-"
RETIREMENT_TOKEN_PREFIX = ".retirement-token-"
RETIREMENT_XATTR = b"user.mt5_arch_retirement"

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
            if row["tick_count"] <= 0:
                raise CostReportError(f"line {line}: tick_count must be positive")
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
            if row["count"] <= 0:
                raise CostReportError(f"line {line}: histogram count must be positive")
            rows.append(row)
    return rows


def _sha256(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def _require_int(mapping: dict[str, Any], key: str, where: str, *, minimum: int = 0) -> int:
    value = mapping.get(key)
    if isinstance(value, bool) or not isinstance(value, int) or value < minimum:
        raise CostReportError(f"{where}: invalid/missing {key}={value!r}")
    return value


def _verify_manifest_export(
    broker_dir: Path,
) -> tuple[dict[str, Any], list[dict[str, Any]], list[dict[str, Any]]]:
    manifest_path = broker_dir / "tick_spreads_complete.json"
    if not manifest_path.is_file():
        raise CostReportError(f"{broker_dir}: missing tick_spreads_complete.json")
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    if manifest.get("schema_version") != EXPECTED_SCHEMA_VERSION:
        raise CostReportError(
            f"{broker_dir}: unsupported schema_version {manifest.get('schema_version')!r}"
        )
    if manifest.get("exporter_version") != EXPECTED_EXPORTER_VERSION:
        raise CostReportError(
            f"{broker_dir}: exporter_version mismatch {manifest.get('exporter_version')!r}"
        )
    if manifest.get("clock_rule") != EXPECTED_CLOCK_RULE:
        raise CostReportError(f"{broker_dir}: clock_rule mismatch {manifest.get('clock_rule')!r}")
    if manifest.get("clock_rule_version") != 1:
        raise CostReportError(f"{broker_dir}: clock_rule_version mismatch")
    if manifest.get("ok") is not True:
        raise CostReportError(f"{broker_dir}: completion ok != true")
    for key in ("copy_errors", "failed_days", "weekday_zero_days", "invalid_quotes"):
        if _require_int(manifest, key, str(broker_dir)) != 0:
            raise CostReportError(f"{broker_dir}: incomplete export {key}={manifest.get(key)!r}")
    if manifest.get("symbols_skipped"):
        raise CostReportError(f"{broker_dir}: skipped symbols {manifest.get('symbols_skipped')!r}")

    requested = manifest.get("symbols_requested")
    if (
        not isinstance(requested, list)
        or not requested
        or not all(isinstance(s, str) and s for s in requested)
    ):
        raise CostReportError(f"{broker_dir}: missing/invalid symbols_requested")
    if len(set(requested)) != len(requested):
        raise CostReportError(f"{broker_dir}: duplicate symbols_requested")

    coverage = manifest.get("coverage")
    if not isinstance(coverage, list) or not coverage:
        raise CostReportError(f"{broker_dir}: missing coverage table")
    coverage_by_symbol: dict[str, dict[str, Any]] = {}
    required_cov = (
        "symbol",
        "requested_days",
        "days_with_ticks",
        "weekend_closed_days",
        "weekday_zero_days",
        "failed_days",
        "invalid_quotes",
        "ticks",
        "eligible",
    )
    for entry in coverage:
        if not isinstance(entry, dict):
            raise CostReportError(f"{broker_dir}: invalid coverage entry {entry!r}")
        missing = [k for k in required_cov if k not in entry]
        if missing:
            raise CostReportError(f"{broker_dir}: coverage entry missing {missing}")
        symbol = entry["symbol"]
        if not isinstance(symbol, str) or not symbol or symbol in coverage_by_symbol:
            raise CostReportError(f"{broker_dir}: invalid/duplicate coverage symbol {symbol!r}")
        if entry.get("eligible") is not True:
            raise CostReportError(f"{broker_dir}: ineligible coverage entry {symbol!r}")
        req_days = _require_int(entry, "requested_days", f"coverage {symbol}", minimum=1)
        with_ticks = _require_int(entry, "days_with_ticks", f"coverage {symbol}")
        weekend = _require_int(entry, "weekend_closed_days", f"coverage {symbol}")
        weekday_zero = _require_int(entry, "weekday_zero_days", f"coverage {symbol}")
        failed = _require_int(entry, "failed_days", f"coverage {symbol}")
        invalid = _require_int(entry, "invalid_quotes", f"coverage {symbol}")
        ticks = _require_int(entry, "ticks", f"coverage {symbol}", minimum=1)
        if failed != 0 or weekday_zero != 0 or invalid != 0 or with_ticks <= 0:
            raise CostReportError(f"{broker_dir}: coverage gap in {symbol!r}")
        if with_ticks + weekend + weekday_zero + failed != req_days:
            raise CostReportError(
                f"{broker_dir}: coverage day accounting mismatch for {symbol!r}: "
                f"{with_ticks}+{weekend}+{weekday_zero}+{failed} != {req_days}"
            )
        if ticks <= 0:
            raise CostReportError(f"{broker_dir}: zero coverage ticks for {symbol!r}")
        coverage_by_symbol[symbol] = entry

    if set(coverage_by_symbol) != set(requested):
        raise CostReportError(
            f"{broker_dir}: requested/coverage symbol mismatch "
            f"requested={sorted(requested)} coverage={sorted(coverage_by_symbol)}"
        )
    daily = manifest.get("daily_coverage")
    if daily is not None:
        if not isinstance(daily, list) or not daily:
            raise CostReportError(f"{broker_dir}: invalid daily_coverage")
        daily_counts: dict[str, int] = defaultdict(int)
        for item in daily:
            if not isinstance(item, dict):
                raise CostReportError(f"{broker_dir}: invalid daily_coverage entry")
            symbol = item.get("symbol")
            date = item.get("date")
            status = item.get("status")
            if not isinstance(symbol, str) or symbol not in coverage_by_symbol:
                raise CostReportError(f"{broker_dir}: daily_coverage unknown symbol {symbol!r}")
            if not isinstance(date, str) or not date:
                raise CostReportError(f"{broker_dir}: daily_coverage missing date")
            if status not in ("ok", "weekend_closed"):
                raise CostReportError(
                    f"{broker_dir}: daily_coverage bad status {status!r} for {symbol} {date}"
                )
            daily_counts[symbol] += 1
        for symbol, entry in coverage_by_symbol.items():
            if daily_counts.get(symbol, 0) != entry["requested_days"]:
                raise CostReportError(
                    f"{broker_dir}: daily_coverage count {daily_counts.get(symbol, 0)} != "
                    f"requested_days {entry['requested_days']} for {symbol!r}"
                )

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
    row_symbols = {r["symbol"] for r in rows}
    if row_symbols != set(requested):
        raise CostReportError(
            f"{broker_dir}: exported symbols {sorted(row_symbols)} != requested {sorted(requested)}"
        )
    summary_ticks_by_symbol: dict[str, int] = defaultdict(int)
    summary_bucket_ticks: dict[tuple[str, int, int], int] = {}
    for row in rows:
        key = (row["symbol"], row["weekday"], row["utc_hour"])
        if key in summary_bucket_ticks:
            raise CostReportError(f"{broker_dir}: duplicate summary bucket {key}")
        summary_bucket_ticks[key] = row["tick_count"]
        summary_ticks_by_symbol[row["symbol"]] += row["tick_count"]
    for symbol, entry in coverage_by_symbol.items():
        if summary_ticks_by_symbol.get(symbol, 0) != entry["ticks"]:
            raise CostReportError(
                f"{broker_dir}: summary ticks {summary_ticks_by_symbol.get(symbol, 0)} != "
                f"coverage ticks {entry['ticks']} for {symbol!r}"
            )

    hist_name = str(manifest.get("hist_file") or "").strip()
    if not hist_name:
        raise CostReportError(f"{broker_dir}: missing histogram CSV (required for pooled stats)")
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
    hist_bucket_counts: dict[tuple[str, int, int], int] = defaultdict(int)
    hist_identities: set[tuple[str, int, int, float]] = set()
    hist_ticks_by_symbol: dict[str, int] = defaultdict(int)
    for h in hist_rows:
        bucket = (h["symbol"], h["weekday"], h["utc_hour"])
        identity = (*bucket, h["spread_bin_pips"])
        if identity in hist_identities:
            raise CostReportError(f"{broker_dir}: duplicate histogram identity {identity}")
        hist_identities.add(identity)
        if bucket not in summary_bucket_ticks:
            raise CostReportError(f"{broker_dir}: histogram bucket missing from summary {bucket}")
        hist_bucket_counts[bucket] += h["count"]
        hist_ticks_by_symbol[h["symbol"]] += h["count"]
    if set(hist_bucket_counts) != set(summary_bucket_ticks):
        raise CostReportError(f"{broker_dir}: histogram buckets do not match summary buckets")
    for bucket, count in hist_bucket_counts.items():
        if count != summary_bucket_ticks[bucket]:
            raise CostReportError(
                f"{broker_dir}: histogram count {count} != summary tick_count "
                f"{summary_bucket_ticks[bucket]} for {bucket}"
            )
    for symbol, entry in coverage_by_symbol.items():
        if hist_ticks_by_symbol.get(symbol, 0) != entry["ticks"]:
            raise CostReportError(
                f"{broker_dir}: histogram ticks {hist_ticks_by_symbol.get(symbol, 0)} != "
                f"coverage ticks {entry['ticks']} for {symbol!r}"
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


def _format_clock_rule(base_tz: str, offset_hours: int) -> str:
    return f"{base_tz}{offset_hours:+d}h"


def _load_clock_rule_status(
    broker: str,
    manifest: dict[str, Any] | None = None,
    rules_path: Path | None = None,
) -> dict[str, Any]:
    """Load and validate shared clock-rule evidence against the export manifest."""
    loc = rules_path or (REPO_ROOT / "config" / "broker_install_dirs.json")
    unknown = {
        "status": "unknown",
        "evidence": None,
        "version": None,
        "reason": "clock_unknown",
    }
    try:
        data = json.loads(loc.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return unknown
    rules = data.get("_server_tz_rules") if isinstance(data, dict) else None
    if not isinstance(rules, dict):
        return unknown
    raw = rules.get(broker.lower()) or rules.get(broker)
    if not isinstance(raw, dict):
        return unknown
    rule = raw.get("server_tz_rule") if isinstance(raw.get("server_tz_rule"), dict) else raw
    status = rule.get("status", "unverified")
    if status not in ("verified", "unverified", "contradictory"):
        status = "unknown"
    evidence = rule.get("evidence") or rule.get("evidence_id")
    if not isinstance(evidence, str) or not evidence.strip():
        evidence = None
    version = rule.get("rule_version", 1)
    result = {
        "status": status,
        "evidence": evidence,
        "version": version if isinstance(version, int) and not isinstance(version, bool) else None,
        "reason": None,
    }
    if status != "verified":
        return result
    if manifest is None:
        result["reason"] = "clock_manifest_missing"
        return result
    rule_broker = rule.get("broker") or rule.get("broker_id")
    if rule_broker is not None and str(rule_broker).strip().lower() != broker.lower():
        result["reason"] = "clock_broker_mismatch"
        return result
    if not isinstance(evidence, str) or not evidence.strip():
        result["reason"] = "clock_evidence_missing"
        return result
    base_tz = rule.get("base_tz")
    offset_hours = rule.get("offset_hours")
    if not isinstance(base_tz, str) or not base_tz.strip():
        result["reason"] = "clock_invalid_timezone"
        return result
    try:
        ZoneInfo(base_tz)
    except (ZoneInfoNotFoundError, ValueError):
        result["reason"] = "clock_invalid_timezone"
        return result
    if (
        isinstance(offset_hours, bool)
        or not isinstance(offset_hours, int)
        or offset_hours < -14
        or offset_hours > 14
    ):
        result["reason"] = "clock_invalid_offset"
        return result
    expected_rule = _format_clock_rule(base_tz, offset_hours)
    if manifest.get("clock_rule") != expected_rule:
        result["reason"] = "clock_rule_mismatch"
        return result
    manifest_version = manifest.get("clock_rule_version")
    if (
        isinstance(manifest_version, bool)
        or not isinstance(manifest_version, int)
        or not isinstance(version, int)
        or isinstance(version, bool)
        or version != manifest_version
    ):
        result["reason"] = "clock_version_mismatch"
        return result
    return result


def _resolve_commission(
    manifest: dict[str, Any], broker_dir: Path
) -> tuple[float | None, str | None, str, str | None, int | None]:
    """Return (usd_per_charge, source, status, basis, round_trip_multiplier)."""
    commission_usd = manifest.get("commission_usd_per_lot_per_side")
    source = manifest.get("commission_source")
    if commission_usd is None or source is None:
        return None, None, "unknown", manifest.get("commission_basis"), None
    if source not in ("deals", "override"):
        raise CostReportError(f"{broker_dir}: unsupported commission_source {source!r}")
    commission_usd = float(commission_usd)
    if not math.isfinite(commission_usd) or commission_usd < 0.0:
        raise CostReportError(f"{broker_dir}: invalid commission {commission_usd!r}")
    if source == "deals":
        samples = manifest.get("commission_samples")
        if not isinstance(samples, int) or samples <= 0:
            raise CostReportError(f"{broker_dir}: deals commission with no samples")
    if source == "override":
        evidence = str(manifest.get("commission_override_evidence") or "").strip()
        if not evidence:
            raise CostReportError(f"{broker_dir}: override commission missing evidence")
    currency = (
        str(manifest.get("commission_currency") or manifest.get("account_currency") or "")
        .strip()
        .upper()
    )
    if currency != "USD":
        raise CostReportError(
            f"{broker_dir}: unsupported commission currency {currency!r}; only USD actionable"
        )
    basis = manifest.get("commission_basis")
    multiplier = manifest.get("commission_round_trip_multiplier")
    if basis == "per_side" and multiplier == 2:
        valid_multiplier = 2
    elif basis == "round_trip" and multiplier == 1:
        valid_multiplier = 1
    else:
        return commission_usd, source, "ambiguous", basis, None
    status = (
        "verified_zero"
        if commission_usd == 0.0
        else ("measured" if source == "deals" else "override")
    )
    return commission_usd, source, status, basis, valid_multiplier


def compute_broker_costs(
    broker_dir: Path,
    *,
    generated_at: str | None = None,
    clock_rules_path: Path | None = None,
) -> tuple[dict[str, Any], dict[str, Any]]:
    """Return (json_payload, extra_summary_data) for one broker export dir."""
    manifest, rows, hist_rows = _verify_manifest_export(broker_dir)
    broker = str(manifest.get("broker") or broker_dir.name).strip().lower()
    by_symbol: dict[str, list[dict[str, Any]]] = defaultdict(list)
    for row in rows:
        by_symbol[row["symbol"]].append(row)
    hist_by_symbol: dict[str, list[dict[str, Any]]] = defaultdict(list)
    for row in hist_rows:
        hist_by_symbol[row["symbol"]].append(row)

    mean_bids = _mean_bid_by_symbol(rows)
    commission_usd, commission_source, commission_status, commission_basis, multiplier = (
        _resolve_commission(manifest, broker_dir)
    )
    clock = _load_clock_rule_status(broker, manifest, clock_rules_path)
    commission_actionable = commission_usd is not None and multiplier is not None
    clock_verified = clock["status"] == "verified" and clock.get("reason") is None
    actionable = commission_actionable and clock_verified
    diagnostic_reason: str | None = None
    if not commission_actionable:
        diagnostic_reason = (
            "commission_unknown" if commission_status == "unknown" else "commission_basis_ambiguous"
        )
    elif not clock_verified:
        diagnostic_reason = clock.get("reason") or f"clock_{clock['status']}"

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
        if not hist_window:
            raise CostReportError(f"{broker_dir}: missing SM-window histogram for {symbol}")
        spread_pips = pooled_histogram_median(
            [(h["spread_bin_pips"], h["count"]) for h in hist_window]
        )
        first = sym_rows[0]
        commission_pips: float | None = None
        pip_value: float | None = None
        round_turn: float | None = None
        if actionable:
            assert commission_usd is not None and multiplier is not None
            pip_value = pip_value_usd_per_lot(
                symbol, first["digits"], first["point"], first["contract_size"], mean_bids
            )
            commission_pips = commission_usd / pip_value
            round_turn = spread_pips + multiplier * commission_pips
            payload[symbol] = round(round_turn, 2)
        else:
            spread_only[symbol] = round(spread_pips, 2)
        details[symbol] = {
            "spread_pips": round(spread_pips, 4),
            "spread_method": "pooled_histogram_median",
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
        "diagnostic_reason": diagnostic_reason,
        "window": ENTRY_WINDOW_LABEL,
        "spread_stat": "pooled histogram median",
        "n_ticks": sum(r["tick_count"] for r in rows if r["utc_hour"] in ENTRY_HOURS_UTC),
        "clock_rule": EXPECTED_CLOCK_RULE,
        "clock_rule_status": clock["status"],
        "clock_rule_version": clock["version"],
        "clock_rule_evidence": clock["evidence"],
        "commission_usd_per_lot_per_side": commission_usd,
        "commission_source": commission_source,
        "commission_status": commission_status,
        "commission_basis": commission_basis,
        "commission_round_trip_multiplier": multiplier,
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
        "diagnostic_reason": diagnostic_reason,
    }
    return payload, extra


def _fmt(value: float | None, digits: int = 3) -> str:
    return "—" if value is None else f"{value:.{digits}f}"


def _resolved_path(path: Path) -> Path:
    try:
        return path.resolve(strict=False)
    except OSError:
        return path.absolute()


def _paths_overlap(a: Path, b: Path) -> bool:
    ra = _resolved_path(a)
    rb = _resolved_path(b)
    return ra == rb or ra in rb.parents or rb in ra.parents


def _swap_current_pointer(generations: Path, generation_name: str) -> None:
    """Atomically replace the current-generation symlink."""
    tmp_link = generations / f".current-{uuid.uuid4().hex}"
    tmp_link.symlink_to(generation_name)
    try:
        os.replace(tmp_link, generations / "current")
    finally:
        if tmp_link.is_symlink():
            tmp_link.unlink()


@contextlib.contextmanager
def _publication_lock(out_dir: Path):
    """Serialize report publishers for one output directory."""
    lock_path = out_dir / ".report-publication.lock"
    if lock_path.is_symlink():
        raise CostReportError(f"refusing symlinked publication lock: {lock_path}")
    with open(lock_path, "a+", encoding="utf-8") as handle:
        fcntl.flock(handle.fileno(), fcntl.LOCK_EX)
        try:
            yield
        finally:
            fcntl.flock(handle.fileno(), fcntl.LOCK_UN)


def _generation_metadata(generation_name: str, created_at: str) -> dict[str, Any]:
    return {
        "owner": GENERATION_OWNER,
        "schema_version": GENERATION_SCHEMA_VERSION,
        "generation": generation_name,
        "created_utc": created_at,
    }


def _read_owned_generation(path: Path, *, staging: bool = False) -> dict[str, Any] | None:
    """Return metadata only for a real directory carrying our ownership marker."""
    if path.is_symlink() or not path.is_dir():
        return None
    metadata_path = path / GENERATION_OWNER_FILENAME
    if metadata_path.is_symlink() or not metadata_path.is_file():
        return None
    try:
        data = json.loads(metadata_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return None
    if not isinstance(data, dict):
        return None
    if data.get("owner") != GENERATION_OWNER:
        return None
    if data.get("schema_version") != GENERATION_SCHEMA_VERSION:
        return None
    generation = data.get("generation")
    if not isinstance(generation, str) or not generation.startswith(GENERATION_PREFIX):
        return None
    suffix = generation[len(GENERATION_PREFIX) :]
    if not suffix or "/" in suffix or "\\" in suffix or suffix in (".", ".."):
        return None
    expected_name = f"{STAGING_PREFIX}{suffix}" if staging else generation
    if path.name != expected_name:
        return None
    return data


def _validate_generation_tree(generations: Path) -> None:
    """Fail closed on unmanaged generation-like entries; preserve unrelated files."""
    for child in sorted(generations.iterdir(), key=lambda p: p.name):
        if child.name == "current":
            if not child.is_symlink():
                raise CostReportError(f"unmanaged current pointer: {child}")
            try:
                target = os.readlink(child)
            except OSError as exc:
                raise CostReportError(f"unreadable current pointer: {child}") from exc
            if "/" in target or "\\" in target or not target.startswith(GENERATION_PREFIX):
                raise CostReportError(f"current points to unmanaged target: {target!r}")
            target_path = generations / target
            if (target_path.exists() or target_path.is_symlink()) and _read_owned_generation(
                target_path
            ) is None:
                raise CostReportError(f"current points to unmanaged generation: {target}")
            continue
        if child.name.startswith(GENERATION_PREFIX):
            if child.is_symlink() or _read_owned_generation(child) is None:
                raise CostReportError(f"unmanaged or symlinked generation directory: {child}")
            continue
        if child.name.startswith(STAGING_PREFIX):
            if child.is_symlink() or _read_owned_generation(child, staging=True) is None:
                raise CostReportError(f"unmanaged or symlinked staging directory: {child}")
            continue
        if child.name == RETIRED_DIRNAME:
            if child.is_symlink() or not child.is_dir():
                raise CostReportError(f"unmanaged or symlinked retired directory: {child}")
            continue
        # Unrelated operator files/directories/symlinks are preserved.


def _remove_tree_no_follow(root: Path) -> None:
    for child in sorted(root.iterdir(), key=lambda p: p.name):
        if child.is_symlink() or not child.is_dir():
            child.unlink()
        else:
            _remove_tree_no_follow(child)
            child.rmdir()
    root.rmdir()


def _retired_area(generations: Path) -> Path:
    """Return the explicitly managed retirement area, failing closed on unsafe entries."""
    retired = generations / RETIRED_DIRNAME
    if retired.is_symlink():
        raise CostReportError(f"refusing symlinked retired directory: {retired}")
    if retired.exists() and not retired.is_dir():
        raise CostReportError(f"retired path exists and is not a directory: {retired}")
    retired.mkdir(exist_ok=True)
    return retired


def _retirement_record_path(retired_root: Path, retirement_id: str) -> Path:
    return retired_root / f"{RETIREMENT_RECORD_PREFIX}{retirement_id}{RETIREMENT_RECORD_SUFFIX}"


def _retired_entry_name(retirement_id: str) -> str:
    return f"{RETIRED_ENTRY_PREFIX}{retirement_id}"


def _retirement_token_name(retirement_id: str) -> str:
    return f"{RETIREMENT_TOKEN_PREFIX}{retirement_id}"


def _set_retirement_xattr(path: Path, retirement_id: str) -> bool:
    if not hasattr(os, "setxattr"):
        return False
    try:
        os.setxattr(path, RETIREMENT_XATTR, retirement_id.encode("ascii"))
        return True
    except OSError:
        return False


def _write_retirement_record(
    retired_root: Path,
    retirement_id: str,
    source_generation: str,
    created_at: str,
    source_inode: int,
    source_dev: int,
    xattr_set: bool,
) -> Path:
    """Durably record ownership outside the directory that will be deleted."""
    record_path = _retirement_record_path(retired_root, retirement_id)
    tmp_path = retired_root / f".{record_path.name}.tmp-{uuid.uuid4().hex[:8]}"
    record = {
        "owner": GENERATION_OWNER,
        "schema_version": GENERATION_SCHEMA_VERSION,
        "retirement_id": retirement_id,
        "retired_name": _retired_entry_name(retirement_id),
        "source_generation": source_generation,
        "source_inode": int(source_inode),
        "source_dev": int(source_dev),
        "token_name": _retirement_token_name(retirement_id),
        "xattr_set": bool(xattr_set),
        "created_utc": created_at,
    }
    with open(tmp_path, "w", encoding="utf-8") as handle:
        handle.write(json.dumps(record, indent=2, sort_keys=True) + "\n")
        handle.flush()
        os.fsync(handle.fileno())
    os.replace(tmp_path, record_path)
    return record_path


def _read_retirement_record(path: Path) -> dict[str, Any] | None:
    """Return a valid retirement record; name prefixes alone are never evidence."""
    if path.is_symlink() or not path.is_file():
        return None
    name = path.name
    if not name.startswith(RETIREMENT_RECORD_PREFIX) or not name.endswith(RETIREMENT_RECORD_SUFFIX):
        return None
    retirement_id = name[len(RETIREMENT_RECORD_PREFIX) : -len(RETIREMENT_RECORD_SUFFIX)]
    if len(retirement_id) != 32 or any(c not in "0123456789abcdef" for c in retirement_id):
        return None
    try:
        record = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return None
    if not isinstance(record, dict):
        return None
    if record.get("owner") != GENERATION_OWNER:
        return None
    if record.get("schema_version") != GENERATION_SCHEMA_VERSION:
        return None
    if record.get("retirement_id") != retirement_id:
        return None
    if record.get("retired_name") != _retired_entry_name(retirement_id):
        return None
    source = record.get("source_generation")
    if not isinstance(source, str) or "/" in source or "\\" in source or source in (".", ".."):
        return None
    if not (source.startswith(GENERATION_PREFIX) or source.startswith(STAGING_PREFIX)):
        return None
    inode = record.get("source_inode")
    dev = record.get("source_dev")
    if isinstance(inode, bool) or not isinstance(inode, int) or inode < 0:
        return None
    if isinstance(dev, bool) or not isinstance(dev, int) or dev < 0:
        return None
    if record.get("token_name") != _retirement_token_name(retirement_id):
        return None
    if not isinstance(record.get("xattr_set"), bool):
        return None
    return record


def _verify_retirement_identity(path: Path, record: dict[str, Any]) -> bool:
    """Verify the directory is the exact one named by the durable record."""
    try:
        stat = os.lstat(path)
    except OSError:
        return False
    if stat.st_ino != record["source_inode"] or stat.st_dev != record["source_dev"]:
        return False
    retirement_id = str(record["retirement_id"])
    if record.get("xattr_set"):
        if not hasattr(os, "getxattr"):
            return False
        try:
            return os.getxattr(path, RETIREMENT_XATTR) == retirement_id.encode("ascii")
        except OSError:
            return False
    token_path = path / str(record["token_name"])
    if token_path.is_symlink():
        return False
    if token_path.exists():
        if not token_path.is_file():
            return False
        try:
            return token_path.read_text(encoding="utf-8").strip() == retirement_id
        except OSError:
            return False
    # A prior interrupted cleanup removed the token last; only an empty
    # directory with the recorded inode can still be ours.
    try:
        return not any(path.iterdir())
    except OSError:
        return False


def _delete_retired_entry(path: Path, record: dict[str, Any]) -> None:
    """Delete a positively identified retired tree, token last."""
    if path.is_symlink() or not path.is_dir():
        raise CostReportError(f"refusing to delete non-directory retired entry: {path}")
    if not _verify_retirement_identity(path, record):
        raise CostReportError(f"retirement identity mismatch: {path}")
    metadata_path = path / GENERATION_OWNER_FILENAME
    token_path = path / str(record["token_name"])
    for child in sorted(path.iterdir(), key=lambda p: p.name):
        if child.name == GENERATION_OWNER_FILENAME or child == token_path:
            continue
        if child.is_symlink() or not child.is_dir():
            child.unlink()
        else:
            _remove_tree_no_follow(child)
    if metadata_path.is_symlink() or metadata_path.exists():
        metadata_path.unlink()
    if token_path.is_symlink() or token_path.exists():
        token_path.unlink()
    path.rmdir()


def _recover_retired_entries(generations: Path) -> None:
    """Finish interrupted retirements using durable records; preserve unowned entries."""
    retired = generations / RETIRED_DIRNAME
    if not retired.exists() and not retired.is_symlink():
        return
    if retired.is_symlink() or not retired.is_dir():
        raise CostReportError(f"unmanaged or symlinked retired directory: {retired}")
    current = generations / "current"
    current_target: str | None = None
    if current.is_symlink():
        try:
            current_target = os.readlink(current)
        except OSError as exc:
            raise CostReportError(f"unreadable current pointer: {current}") from exc
    for child in sorted(retired.iterdir(), key=lambda p: p.name):
        record = _read_retirement_record(child)
        if record is None:
            # Unrelated files/directories/symlinks are preserved, even when
            # their names happen to look like generations or retirement entries.
            continue
        retired_path = retired / str(record["retired_name"])
        source = generations / str(record["source_generation"])
        retired_exists = retired_path.exists() or retired_path.is_symlink()
        source_exists = source.exists() or source.is_symlink()
        if retired_exists and source_exists:
            raise CostReportError(
                f"ambiguous retirement: both source and destination exist: {source} -> {retired_path}"
            )
        if retired_exists:
            _delete_retired_entry(retired_path, record)
        elif source_exists:
            if current_target == source.name:
                raise CostReportError(f"refusing to retire current generation: {source}")
            if source.is_symlink() or not source.is_dir():
                raise CostReportError(f"unmanaged or symlinked generation directory: {source}")
            if not _verify_retirement_identity(source, record):
                raise CostReportError(f"retirement identity mismatch: {source}")
            staging = source.name.startswith(STAGING_PREFIX)
            if _read_owned_generation(source, staging=staging) is None:
                raise CostReportError(f"unmanaged or symlinked generation directory: {source}")
            os.rename(source, retired_path)
            _delete_retired_entry(retired_path, record)
        child.unlink()


def _remove_owned_generation(path: Path, *, staging: bool = False) -> None:
    """Atomically retire an owned generation/staging tree, then delete it.

    A durable record outside the tree is written before the atomic rename, so
    recovery never relies on directory names and never deletes unowned data.
    """
    if _read_owned_generation(path, staging=staging) is None:
        raise CostReportError(f"refusing to delete unmanaged generation directory: {path}")
    retired_root = _retired_area(path.parent)
    retirement_id = uuid.uuid4().hex
    token_name = _retirement_token_name(retirement_id)
    for child in path.iterdir():
        if child.name.startswith(RETIREMENT_TOKEN_PREFIX):
            if child.is_symlink() or not child.is_file():
                raise CostReportError(f"unmanaged retirement token: {child}")
            child.unlink()
    token_path = path / token_name
    token_path.write_text(retirement_id + "\n", encoding="utf-8")
    xattr_set = _set_retirement_xattr(path, retirement_id)
    source_stat = path.stat()
    record_path = _write_retirement_record(
        retired_root,
        retirement_id,
        path.name,
        datetime.now(UTC).strftime("%Y-%m-%dT%H:%M:%SZ"),
        source_stat.st_ino,
        source_stat.st_dev,
        xattr_set,
    )
    record = json.loads(record_path.read_text(encoding="utf-8"))
    retired_path = retired_root / _retired_entry_name(retirement_id)
    os.rename(path, retired_path)
    _delete_retired_entry(retired_path, record)
    record_path.unlink()


def _cleanup_owned_generations(generations: Path, keep: set[str]) -> None:
    """Delete only positively owned obsolete generations; preserve everything else."""
    for child in sorted(generations.iterdir(), key=lambda p: p.name):
        if child.name in keep or child.name == "current":
            continue
        if child.name.startswith(GENERATION_PREFIX):
            if _read_owned_generation(child) is None:
                raise CostReportError(f"unmanaged or symlinked generation directory: {child}")
            _remove_owned_generation(child)
        elif child.name.startswith(STAGING_PREFIX):
            if _read_owned_generation(child, staging=True) is None:
                raise CostReportError(f"unmanaged or symlinked staging directory: {child}")
            _remove_owned_generation(child, staging=True)
        # Unrelated operator files/directories/symlinks are preserved.


def _ensure_managed_link(out_dir: Path, name: str) -> bool:
    """Create a managed top-level symlink; return True when newly created."""
    link = out_dir / name
    target = Path(".generations") / "current" / name
    if link.is_symlink():
        try:
            if os.readlink(link) == str(target):
                return False
        except OSError:
            pass
        raise CostReportError(f"refusing to overwrite non-managed symlink: {link}")
    if link.exists():
        raise CostReportError(f"refusing to overwrite existing operator file: {link}")
    link.symlink_to(target)
    return True


def _cleanup_stale_managed_links(out_dir: Path, keep: set[str]) -> None:
    for child in out_dir.iterdir():
        if child.name in keep or not child.is_symlink():
            continue
        try:
            expected = str(Path(".generations") / "current" / child.name)
            if os.readlink(child) == expected:
                child.unlink()
        except OSError:
            continue


def write_reports(
    exports_dir: Path,
    out_dir: Path,
    *,
    generated_at: str | None = None,
    clock_rules_path: Path | None = None,
) -> list[Path]:
    if not exports_dir.is_dir():
        raise CostReportError(f"exports dir not found: {exports_dir}")
    if _paths_overlap(exports_dir, out_dir):
        raise CostReportError(
            f"exports dir and output dir must not overlap: exports={exports_dir} out={out_dir}"
        )
    broker_dirs = sorted(
        p
        for p in exports_dir.iterdir()
        if p.is_dir() and (p / "tick_spreads_complete.json").is_file()
    )
    if not broker_dirs:
        raise CostReportError(f"no broker exports under {exports_dir}")
    if out_dir.exists() and not out_dir.is_dir():
        raise CostReportError(f"output path exists and is not a directory: {out_dir}")

    out_dir.mkdir(parents=True, exist_ok=True)
    with _publication_lock(out_dir):
        generations = out_dir / ".generations"
        if generations.is_symlink():
            raise CostReportError(f"refusing symlinked generations directory: {generations}")
        if generations.exists() and not generations.is_dir():
            raise CostReportError(f"generations path exists and is not a directory: {generations}")
        generations.mkdir(parents=True, exist_ok=True)
        _validate_generation_tree(generations)
        _recover_retired_entries(generations)

        staging = Path(tempfile.mkdtemp(prefix=STAGING_PREFIX, dir=generations))
        suffix = staging.name[len(STAGING_PREFIX) :]
        generation_name = f"{GENERATION_PREFIX}{suffix}"
        gen_dir = generations / generation_name
        created_at = generated_at or datetime.now(UTC).strftime("%Y-%m-%dT%H:%M:%SZ")
        written_names: list[str] = []
        try:
            (staging / GENERATION_OWNER_FILENAME).write_text(
                json.dumps(
                    _generation_metadata(generation_name, created_at), indent=2, sort_keys=True
                )
                + "\n",
                encoding="utf-8",
            )
            summary_lines = [
                "# Broker all-in cost report",
                "",
                f"- Generated: {created_at}",
                f"- Entry windows: {ENTRY_WINDOW_LABEL}",
                "- Actionable round-turn pips = pooled spread pips + commission basis multiplier x measured commission",
                "",
            ]
            for broker_dir in broker_dirs:
                payload, extra = compute_broker_costs(
                    broker_dir, generated_at=generated_at, clock_rules_path=clock_rules_path
                )
                meta = payload["_meta"]
                broker = meta["broker"]
                if "/" in broker or "\\" in broker or broker in (".", ".."):
                    raise CostReportError(f"invalid broker name {broker!r}")
                actionable = bool(meta.get("actionable"))
                filename = f"{broker}.json" if actionable else f"{broker}.diagnostic.json"
                (staging / filename).write_text(
                    json.dumps(payload, indent=2, sort_keys=False) + "\n", encoding="utf-8"
                )
                written_names.append(filename)
                reason = meta.get("diagnostic_reason")
                summary_lines += [
                    f"## {broker}",
                    "",
                    f"- Status: {'ACTIONABLE' if actionable else 'DIAGNOSTIC ONLY'}"
                    + (f" ({reason})" if reason else ""),
                    f"- Account server: `{meta.get('account_server')}`",
                    f"- Clock rule: {meta.get('clock_rule')} ({meta.get('clock_rule_status')})",
                    f"- Commission: {_fmt(meta.get('commission_usd_per_lot_per_side'), 4)} USD/lot "
                    f"(status: {meta.get('commission_status')}, basis: {meta.get('commission_basis')}, "
                    f"multiplier: {meta.get('commission_round_trip_multiplier')}, "
                    f"samples: {meta.get('commission_samples')})",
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
            (staging / "summary.md").write_text("\n".join(summary_lines) + "\n", encoding="utf-8")
            written_names.append("summary.md")

            staging.rename(gen_dir)
            created_links: list[Path] = []
            swapped = False
            try:
                for name in written_names:
                    if _ensure_managed_link(out_dir, name):
                        created_links.append(out_dir / name)
                _swap_current_pointer(generations, generation_name)
                swapped = True
            except Exception:
                for link in created_links:
                    try:
                        if link.is_symlink():
                            link.unlink()
                    except OSError:
                        pass
                if not swapped and gen_dir.exists():
                    _remove_owned_generation(gen_dir)
                raise

            _cleanup_stale_managed_links(out_dir, set(written_names))
            _cleanup_owned_generations(generations, {generation_name})
        except Exception:
            if staging.exists():
                with contextlib.suppress(Exception):
                    _remove_owned_generation(staging, staging=True)
            raise
    return [out_dir / name for name in written_names]


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--exports-dir", type=Path, default=DEFAULT_EXPORTS_DIR)
    parser.add_argument("--out-dir", type=Path, default=None)
    parser.add_argument(
        "--date", default=None, help="Output date folder YYYY-MM-DD (UTC today default)"
    )
    parser.add_argument("--generated-at", default=None, help="Override generated UTC timestamp")
    parser.add_argument(
        "--clock-rules", type=Path, default=None, help="Path to broker_install_dirs.json"
    )
    args = parser.parse_args(argv)
    date_tag = args.date or datetime.now(UTC).strftime("%Y-%m-%d")
    out_dir = args.out_dir or (DEFAULT_OUT_ROOT / date_tag)
    try:
        written = write_reports(
            args.exports_dir,
            out_dir,
            generated_at=args.generated_at,
            clock_rules_path=args.clock_rules,
        )
    except (OSError, json.JSONDecodeError, CostReportError) as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 1
    for path in written:
        print(path)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
