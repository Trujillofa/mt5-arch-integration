"""MetaTrader 5 economic-calendar CSV reader and server-clock conversion.

The MQL5 exporter writes raw trade-server wall clock timestamps (``time_server``);
they are never UTC. Convert them per date with ``server_to_utc``. The broker
clock rules live in ``config/broker_install_dirs.json`` under
``_server_tz_rules``: server wall clock = base timezone wall clock + offset hours
(ET+7 for the brokers proven in the NY-13:30 lane). Unknown brokers raise; do not
guess an offset.
"""

from __future__ import annotations

import csv
import json
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Literal
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from pydantic import BaseModel, ConfigDict

from mt5_arch.brokers import repo_root

CALENDAR_COLUMNS: tuple[str, ...] = (
    "value_id",
    "event_id",
    "event_code",
    "event_name",
    "country_code",
    "currency",
    "importance",
    "event_type",
    "sector",
    "frequency",
    "time_mode",
    "unit",
    "multiplier",
    "digits",
    "time_server",
    "period",
    "revision",
    "actual",
    "forecast",
    "prev",
    "revised_prev",
    "impact_type",
)

BROKER_INSTALL_DIRS_REL = Path("config") / "broker_install_dirs.json"
SERVER_TZ_RULES_KEY = "_server_tz_rules"


class CalendarCsvError(ValueError):
    """Malformed calendar CSV row (message includes 1-based line number)."""


class ServerClockError(ValueError):
    """Server timestamp cannot be converted unambiguously to UTC."""


ClockRuleStatus = Literal["verified", "unverified", "contradictory"]


@dataclass(frozen=True)
class ServerClockRule:
    """Per-broker server wall-clock rule with evidence status."""

    base_tz: str
    offset_hours: int
    status: ClockRuleStatus = "unverified"
    evidence: str | None = None
    rule_version: int = 1


class CalendarValue(BaseModel):
    """One economic-calendar value row exported from MT5."""

    model_config = ConfigDict(frozen=True, extra="forbid")

    value_id: int
    event_id: int
    event_code: str
    event_name: str
    country_code: str
    currency: str
    importance: int
    event_type: int
    sector: int
    frequency: int
    time_mode: int
    unit: int
    multiplier: int
    digits: int
    time_server: datetime
    period: str | None = None
    revision: int | None = None
    actual: float | None = None
    forecast: float | None = None
    prev: float | None = None
    revised_prev: float | None = None
    impact_type: int


def _parse_time_server(raw: str, *, line: int) -> datetime:
    text = raw.strip()
    if not text:
        raise CalendarCsvError(f"line {line}: time_server is required")
    formats = (
        "%Y.%m.%d %H:%M:%S",
        "%Y.%m.%d %H:%M",
        "%Y-%m-%d %H:%M:%S",
        "%Y-%m-%d %H:%M",
    )
    for fmt in formats:
        try:
            return datetime.strptime(text, fmt)
        except ValueError:
            continue
    try:
        parsed = datetime.fromisoformat(text)
    except ValueError as exc:
        raise CalendarCsvError(f"line {line}: invalid time_server {raw!r}") from exc
    if parsed.tzinfo is not None:
        raise CalendarCsvError(f"line {line}: time_server must be naive server time")
    return parsed


def _parse_int(raw: str, *, line: int, field: str, required: bool = True) -> int | None:
    text = raw.strip()
    if not text:
        if required:
            raise CalendarCsvError(f"line {line}: {field} is required")
        return None
    try:
        return int(text)
    except ValueError as exc:
        raise CalendarCsvError(f"line {line}: invalid int {field}={raw!r}") from exc


def _parse_float(raw: str, *, line: int, field: str) -> float | None:
    text = raw.strip()
    if not text:
        return None
    try:
        value = float(text)
    except ValueError as exc:
        raise CalendarCsvError(f"line {line}: invalid float {field}={raw!r}") from exc
    if value != value or value in (float("inf"), float("-inf")):
        raise CalendarCsvError(f"line {line}: non-finite {field}={raw!r}")
    return value


def load_calendar_csv(path: Path | str) -> list[CalendarValue]:
    """Load and strictly validate an exported ``calendar_values_*.csv`` file."""
    csv_path = Path(path)
    rows: list[CalendarValue] = []
    seen_value_ids: dict[int, int] = {}
    country_currency: dict[str, str] = {}
    with csv_path.open("r", encoding="utf-8-sig", newline="") as handle:
        reader = csv.reader(handle)
        try:
            header = next(reader)
        except StopIteration as exc:
            raise CalendarCsvError("line 1: empty CSV (missing header)") from exc
        if tuple(cell.strip() for cell in header) != CALENDAR_COLUMNS:
            raise CalendarCsvError(
                f"line 1: unexpected header {header!r}; expected {list(CALENDAR_COLUMNS)!r}"
            )
        for raw_row in reader:
            line = reader.line_num
            if not raw_row or not any(cell.strip() for cell in raw_row):
                continue
            if len(raw_row) != len(CALENDAR_COLUMNS):
                raise CalendarCsvError(
                    f"line {line}: expected {len(CALENDAR_COLUMNS)} columns, got {len(raw_row)}"
                )
            cells = dict(zip(CALENDAR_COLUMNS, raw_row, strict=True))
            period_raw = cells["period"].strip()
            value_id = _parse_int(cells["value_id"], line=line, field="value_id")
            if value_id in seen_value_ids:
                raise CalendarCsvError(
                    f"line {line}: duplicate value_id {value_id} "
                    f"(first seen on line {seen_value_ids[value_id]})"
                )
            seen_value_ids[value_id] = line
            country_code = cells["country_code"].strip().upper()
            currency = cells["currency"].strip().upper()
            event_code = cells["event_code"].strip()
            event_name = cells["event_name"].strip()
            if len(country_code) != 2 or not country_code.isalpha():
                raise CalendarCsvError(f"line {line}: invalid country_code {country_code!r}")
            if len(currency) != 3 or not currency.isalpha():
                raise CalendarCsvError(f"line {line}: invalid currency {currency!r}")
            if not event_code:
                raise CalendarCsvError(f"line {line}: event_code is required")
            if not event_name:
                raise CalendarCsvError(f"line {line}: event_name is required")
            prior_currency = country_currency.get(country_code)
            if prior_currency is not None and prior_currency != currency:
                raise CalendarCsvError(
                    f"line {line}: country {country_code} currency mismatch "
                    f"{currency!r} vs {prior_currency!r}"
                )
            country_currency[country_code] = currency
            rows.append(
                CalendarValue(
                    value_id=value_id,
                    event_id=_parse_int(cells["event_id"], line=line, field="event_id"),
                    event_code=event_code,
                    event_name=event_name,
                    country_code=country_code,
                    currency=currency,
                    importance=_parse_int(cells["importance"], line=line, field="importance"),
                    event_type=_parse_int(cells["event_type"], line=line, field="event_type"),
                    sector=_parse_int(cells["sector"], line=line, field="sector"),
                    frequency=_parse_int(cells["frequency"], line=line, field="frequency"),
                    time_mode=_parse_int(cells["time_mode"], line=line, field="time_mode"),
                    unit=_parse_int(cells["unit"], line=line, field="unit"),
                    multiplier=_parse_int(cells["multiplier"], line=line, field="multiplier"),
                    digits=_parse_int(cells["digits"], line=line, field="digits"),
                    time_server=_parse_time_server(cells["time_server"], line=line),
                    period=period_raw or None,
                    revision=_parse_int(
                        cells["revision"], line=line, field="revision", required=False
                    ),
                    actual=_parse_float(cells["actual"], line=line, field="actual"),
                    forecast=_parse_float(cells["forecast"], line=line, field="forecast"),
                    prev=_parse_float(cells["prev"], line=line, field="prev"),
                    revised_prev=_parse_float(cells["revised_prev"], line=line, field="revised_prev"),
                    impact_type=_parse_int(cells["impact_type"], line=line, field="impact_type"),
                )
            )
    return rows


def _server_tz_rules_path() -> Path:
    return repo_root() / BROKER_INSTALL_DIRS_REL


def _parse_tz_rule(broker: str, raw: object) -> tuple[str, int]:
    if isinstance(raw, dict) and "server_tz_rule" in raw:
        raw = raw["server_tz_rule"]
    if isinstance(raw, str):
        text = raw.strip()
        # Compact form: base timezone followed by signed offset hours, e.g.
        # "America/New_York+7h" or "Europe/London+0h".
        if not text.endswith("h"):
            raise ServerClockError(f"broker {broker!r}: invalid server_tz_rule {raw!r}")
        offset_part = None
        for index in range(len(text) - 2, -1, -1):
            if text[index] in "+-":
                offset_part = text[index:]
                tz_name = text[:index]
                break
        if offset_part is None:
            raise ServerClockError(f"broker {broker!r}: invalid server_tz_rule {raw!r}")
        try:
            offset_hours = int(offset_part[:-1])
        except ValueError as exc:
            raise ServerClockError(f"broker {broker!r}: invalid server_tz_rule {raw!r}") from exc
        return tz_name, offset_hours
    if isinstance(raw, dict):
        tz_name = raw.get("base_tz")
        offset = raw.get("offset_hours")
        if isinstance(tz_name, str) and isinstance(offset, int) and not isinstance(offset, bool):
            return tz_name, offset
    raise ServerClockError(f"broker {broker!r}: invalid server_tz_rule {raw!r}")


def _parse_clock_rule_status(broker: str, raw: object) -> ClockRuleStatus:
    status = "unverified"
    if isinstance(raw, dict):
        candidate = raw.get("status")
        if candidate is None and isinstance(raw.get("server_tz_rule"), dict):
            candidate = raw["server_tz_rule"].get("status")
        if candidate is not None:
            status = candidate
    if status not in ("verified", "unverified", "contradictory"):
        raise ServerClockError(f"broker {broker!r}: invalid clock rule status {status!r}")
    return status  # type: ignore[return-value]


def load_server_clock_rules(path: Path | None = None) -> dict[str, ServerClockRule]:
    """Load per-broker server clock rules with evidence status."""
    loc = path or _server_tz_rules_path()
    try:
        data = json.loads(loc.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return {}
    raw_rules = data.get(SERVER_TZ_RULES_KEY)
    if not isinstance(raw_rules, dict):
        return {}
    rules: dict[str, ServerClockRule] = {}
    for broker, raw in raw_rules.items():
        if broker.startswith("_"):
            continue
        tz_name, offset_hours = _parse_tz_rule(broker, raw)
        try:
            ZoneInfo(tz_name)
        except ZoneInfoNotFoundError as exc:
            raise ServerClockError(
                f"broker {broker!r}: unknown base timezone {tz_name!r}"
            ) from exc
        evidence = None
        rule_version = 1
        raw_rule = raw
        if isinstance(raw, dict):
            if isinstance(raw.get("server_tz_rule"), dict):
                raw_rule = raw["server_tz_rule"]
            candidate_evidence = raw_rule.get("evidence") or raw_rule.get("evidence_id")
            if isinstance(candidate_evidence, str) and candidate_evidence.strip():
                evidence = candidate_evidence.strip()
            candidate_version = raw_rule.get("rule_version", 1)
            if isinstance(candidate_version, int) and not isinstance(candidate_version, bool):
                rule_version = candidate_version
        rules[broker.strip().lower()] = ServerClockRule(
            base_tz=tz_name,
            offset_hours=offset_hours,
            status=_parse_clock_rule_status(broker, raw),
            evidence=evidence,
            rule_version=rule_version,
        )
    return rules


def load_server_tz_rules(path: Path | None = None) -> dict[str, tuple[str, int]]:
    """Backward-compatible tuple view of ``load_server_clock_rules``."""
    return {
        broker: (rule.base_tz, rule.offset_hours)
        for broker, rule in load_server_clock_rules(path).items()
    }


def server_to_utc(
    ts_server: datetime,
    broker: str,
    *,
    rules_path: Path | None = None,
    require_verified: bool = False,
) -> datetime:
    """Convert a naive MT5 trade-server timestamp to timezone-aware UTC.

    The broker rule is per-date (server wall = base timezone local wall +
    offset hours), so US DST transitions are followed. Unknown brokers and
    contradictory clock rules always raise. ``require_verified=True`` also
    rejects configured-but-unverified rules for timestamp-dependent research;
    default mode permits them for diagnostic exports only.
    """
    if not isinstance(ts_server, datetime):
        raise TypeError("ts_server must be a datetime")
    if ts_server.tzinfo is not None:
        raise ServerClockError(
            "ts_server must be naive trade-server time (not timezone-aware)"
        )
    name = str(broker or "").strip().lower()
    if not name:
        raise ServerClockError("broker is required to convert server time")
    rules = load_server_clock_rules(rules_path)
    if name not in rules:
        raise ServerClockError(
            f"unknown broker for server-clock conversion: {broker!r} "
            "(add a server_tz_rule entry; refusing to guess)"
        )
    rule = rules[name]
    if rule.status == "contradictory":
        raise ServerClockError(
            f"broker {broker!r} has contradictory server-clock evidence; conversion blocked"
        )
    if require_verified and rule.status != "verified":
        raise ServerClockError(
            f"broker {broker!r} server-clock rule is {rule.status!r}, not verified; "
            "require a lag-zero comparison before timestamp-dependent research"
        )
    tz_name, offset_hours = rule.base_tz, rule.offset_hours
    tz = ZoneInfo(tz_name)
    local_naive = ts_server - timedelta(hours=offset_hours)
    local_first = local_naive.replace(tzinfo=tz, fold=0)
    local_second = local_naive.replace(tzinfo=tz, fold=1)
    utc = local_first.astimezone(UTC)
    roundtrip = utc.astimezone(tz).replace(tzinfo=None)
    if roundtrip != local_naive:
        raise ServerClockError(
            f"server time {ts_server.isoformat()} is a nonexistent local time "
            f"in {tz_name} for broker {broker!r}"
        )
    if local_second.utcoffset() != local_first.utcoffset():
        raise ServerClockError(
            f"server time {ts_server.isoformat()} is ambiguous across DST in "
            f"{tz_name} for broker {broker!r}"
        )
    return utc
