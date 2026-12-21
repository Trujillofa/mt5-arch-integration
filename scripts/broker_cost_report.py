#!/usr/bin/env python3
"""Offline all-in broker cost report from ExportTickSpreads exports.

Reads ``results/broker_costs/exports/<broker>/`` (CSV + tick_spreads_complete.json),
takes the weighted median spread in the Session Momentum entry windows
(UTC 01-03, 08-10, 13-15), adds 2 x commission per side converted from
USD/lot to pips via pip value per lot, and writes:

- ``results/broker_costs/<date>/<broker>.json`` (CT-2: pair -> round-turn pips + _meta)
- ``results/broker_costs/<date>/summary.md``

Read-only/offline: no MT5 connection, no orders.
"""

from __future__ import annotations

import argparse
import csv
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

# Match the plan / Session Momentum UTC entry windows (half-open).
ENTRY_HOURS_UTC: tuple[int, ...] = (1, 2, 8, 9, 13, 14)
ENTRY_WINDOW_LABEL = "UTC 01-03, 08-10, 13-15"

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


class CostReportError(RuntimeError):
    """Malformed export or missing conversion data."""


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
            rows.append(
                {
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
            )
    return rows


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


def compute_broker_costs(
    broker_dir: Path, *, generated_at: str | None = None
) -> tuple[dict[str, Any], dict[str, Any]]:
    """Return (ct2_json_payload, extra_summary_data) for one broker export dir."""
    manifest_path = broker_dir / "tick_spreads_complete.json"
    if not manifest_path.is_file():
        raise CostReportError(f"{broker_dir}: missing tick_spreads_complete.json")
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    if not manifest.get("ok"):
        raise CostReportError(f"{broker_dir}: completion ok != true")
    broker = str(manifest.get("broker") or broker_dir.name).strip().lower()
    csv_name = str(manifest.get("csv_file") or "").strip()
    if not csv_name:
        raise CostReportError(f"{broker_dir}: manifest csv_file missing")
    csv_path = broker_dir / Path(csv_name).name
    if not csv_path.is_file():
        raise CostReportError(f"{broker_dir}: missing CSV {csv_path.name}")

    rows = load_tick_spread_csv(csv_path)
    by_symbol: dict[str, list[dict[str, Any]]] = defaultdict(list)
    for row in rows:
        if row["symbol"]:
            by_symbol[row["symbol"]].append(row)

    mean_bids = _mean_bid_by_symbol(rows)
    commission_usd = manifest.get("commission_usd_per_lot_per_side")
    commission_source = manifest.get("commission_source")
    if commission_usd is not None:
        commission_usd = float(commission_usd)
        if not math.isfinite(commission_usd) or commission_usd < 0.0:
            raise CostReportError(f"{broker_dir}: invalid commission {commission_usd!r}")
    else:
        commission_source = None

    payload: dict[str, Any] = {}
    details: dict[str, Any] = {}
    pip_value_by_symbol: dict[str, float | None] = {}
    comm_pips_by_symbol: dict[str, float | None] = {}

    for symbol in sorted(by_symbol):
        sym_rows = by_symbol[symbol]
        window_rows = [r for r in sym_rows if r["utc_hour"] in ENTRY_HOURS_UTC and r["tick_count"] > 0]
        if not window_rows:
            details[symbol] = {"skipped": "no_sm_window_ticks"}
            continue
        spread_pips = weighted_median(
            [(r["median_spread_pips"], r["tick_count"]) for r in window_rows]
        )
        first = sym_rows[0]
        commission_pips: float | None = None
        pip_value: float | None = None
        if commission_usd is not None:
            pip_value = pip_value_usd_per_lot(
                symbol,
                first["digits"],
                first["point"],
                first["contract_size"],
                mean_bids,
            )
            commission_pips = commission_usd / pip_value
        round_turn = spread_pips + (0.0 if commission_pips is None else 2.0 * commission_pips)
        payload[symbol] = round(round_turn, 2)
        pip_value_by_symbol[symbol] = pip_value
        comm_pips_by_symbol[symbol] = commission_pips
        details[symbol] = {
            "spread_pips": round(spread_pips, 4),
            "commission_pips_per_side": (
                None if commission_pips is None else round(commission_pips, 4)
            ),
            "round_turn_pips": round(round_turn, 4),
            "window_ticks": sum(r["tick_count"] for r in window_rows),
            "total_ticks": sum(r["tick_count"] for r in sym_rows),
        }

    if not payload:
        raise CostReportError(f"{broker_dir}: no symbols with SM-window ticks")

    payload["_meta"] = {
        "broker": broker,
        "generated_utc": generated_at or datetime.now(UTC).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "window": ENTRY_WINDOW_LABEL,
        "spread_stat": "tick_count-weighted median of hourly median spread pips",
        "n_ticks": sum(r["tick_count"] for r in rows if r["utc_hour"] in ENTRY_HOURS_UTC),
        "commission_usd_per_lot_per_side": commission_usd,
        "commission_source": commission_source,
        "commission_samples": manifest.get("commission_samples"),
        "account_server": manifest.get("account_server"),
        "run_id": manifest.get("run_id"),
        "csv_sha256": manifest.get("csv_sha256"),
        "symbols": sorted(payload.keys() - {"_meta"}),
    }
    extra = {
        "broker": broker,
        "details": details,
        "manifest": manifest,
        "pip_value_by_symbol": pip_value_by_symbol,
        "comm_pips_by_symbol": comm_pips_by_symbol,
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
        p for p in exports_dir.iterdir() if p.is_dir() and (p / "tick_spreads_complete.json").is_file()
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
        "- Round-turn pips = weighted median spread pips + 2 x commission per side (converted via pip value)",
        "",
    ]

    for broker_dir in broker_dirs:
        payload, extra = compute_broker_costs(broker_dir, generated_at=generated_at)
        broker = payload["_meta"]["broker"]
        meta = payload["_meta"]
        json_path = out_dir / f"{broker}.json"
        json_path.write_text(json.dumps(payload, indent=2, sort_keys=False) + "\n", encoding="utf-8")
        written.append(json_path)
        summary_lines += [
            f"## {broker}",
            "",
            f"- Account server: `{meta.get('account_server')}`",
            f"- Commission: {_fmt(meta.get('commission_usd_per_lot_per_side'), 4)} USD/lot/side "
            f"(source: {meta.get('commission_source')}, samples: {meta.get('commission_samples')})",
            f"- Window ticks: {meta.get('n_ticks')}",
            "",
            "| Pair | Spread pips | Commission pp/side | Round-turn pips | Window ticks |",
            "|------|-------------:|-------------------:|----------------:|-------------:|",
        ]
        for symbol in sorted(payload.keys() - {"_meta"}):
            detail = extra["details"][symbol]
            summary_lines.append(
                f"| {symbol} | {_fmt(detail.get('spread_pips'), 3)} | "
                f"{_fmt(detail.get('commission_pips_per_side'), 3)} | "
                f"{_fmt(detail.get('round_turn_pips'), 2)} | {detail.get('window_ticks')} |"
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
