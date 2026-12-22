"""Offline tests for the MT-5 economic-calendar reader and clock rule."""

from __future__ import annotations

from datetime import UTC, datetime
from pathlib import Path

import pytest

from mt5_arch.calendar import (
    CALENDAR_COLUMNS,
    CalendarCsvError,
    ServerClockError,
    load_calendar_csv,
    load_server_tz_rules,
    server_to_utc,
)
from mt5_arch.cli import main

HEADER = ",".join(CALENDAR_COLUMNS)

ROWS = [
    "1,1001,nonfarm-payrolls,Nonfarm Payrolls,US,USD,3,0,1,1,0,0,1,3,2026.01.09 15:30:00,,1,256.0,160.0,212.0,218.0,0",
    "2,1001,nonfarm-payrolls,Nonfarm Payrolls,US,USD,3,0,1,1,0,0,1,3,2026.07.03 15:30:00,,1,147.0,,150.0,,0",
    "3,1002,cpi,Consumer Price Index,US,USD,3,0,1,1,0,0,1,1,2026.07.03 15:30:00,,1,0.2,0.3,,,0",
    "4,1003,holiday,Independence Day,US,USD,1,2,0,0,1,0,1,0,2026.07.03 00:00:00,,,0.0,,,,0",
]


def _write(tmp_path: Path, rows: list[str] | None = None, header: str = HEADER) -> Path:
    path = tmp_path / "calendar_values.csv"
    path.write_text("\n".join([header, *(rows or ROWS)]) + "\n", encoding="utf-8")
    return path


def test_load_calendar_csv_keeps_blanks_as_none(tmp_path: Path) -> None:
    rows = load_calendar_csv(_write(tmp_path))
    assert len(rows) == 4
    first = rows[0]
    assert first.event_code == "nonfarm-payrolls"
    assert first.time_server == datetime(2026, 1, 9, 15, 30)
    assert first.forecast == 160.0
    assert first.actual == 256.0
    assert rows[1].forecast is None
    assert rows[1].revised_prev is None
    assert rows[3].actual == 0.0  # a real printed zero is not blank/missing
    assert rows[3].forecast is None
    assert rows[3].period is None


def test_bad_row_reports_line_number(tmp_path: Path) -> None:
    bad = "not-an-int,1001,nonfarm-payrolls,Nonfarm Payrolls,US,USD,3,0,1,1,0,0,1,3,2026.01.09 15:30:00,,1,256.0,160.0,212.0,218.0,0"
    with pytest.raises(CalendarCsvError, match="line 3"):
        load_calendar_csv(_write(tmp_path, [ROWS[0], bad]))


def test_bad_header_rejected(tmp_path: Path) -> None:
    with pytest.raises(CalendarCsvError, match="line 1"):
        load_calendar_csv(_write(tmp_path, ["1,2,3"], header="foo,bar"))


def test_time_server_rejects_timezone_aware_stamp(tmp_path: Path) -> None:
    bad = ROWS[0].replace("2026.01.09 15:30:00", "2026-01-09T15:30:00+03:00")
    with pytest.raises(CalendarCsvError, match="line 2"):
        load_calendar_csv(_write(tmp_path, [bad]))


@pytest.mark.parametrize(
    ("server", "expected_utc"),
    [
        # EST (UTC-5): NY 08:30 -> UTC 13:30; server = NY+7 = 15:30.
        (datetime(2026, 1, 9, 15, 30), datetime(2026, 1, 9, 13, 30, tzinfo=UTC)),
        # EDT (UTC-4): NY 08:30 -> UTC 12:30.
        (datetime(2026, 7, 3, 15, 30), datetime(2026, 7, 3, 12, 30, tzinfo=UTC)),
        # US DST starts 2026-03-08: Friday Mar 6 stays EST, Friday Mar 13 is EDT.
        (datetime(2026, 3, 6, 15, 30), datetime(2026, 3, 6, 13, 30, tzinfo=UTC)),
        (datetime(2026, 3, 13, 15, 30), datetime(2026, 3, 13, 12, 30, tzinfo=UTC)),
        # US DST ends 2026-11-01: Oct 30 is EDT, Nov 6 is EST.
        (datetime(2026, 10, 30, 15, 30), datetime(2026, 10, 30, 12, 30, tzinfo=UTC)),
        (datetime(2026, 11, 6, 15, 30), datetime(2026, 11, 6, 13, 30, tzinfo=UTC)),
    ],
)
def test_server_to_utc_follows_us_dst(server: datetime, expected_utc: datetime) -> None:
    assert server_to_utc(server, "vantage") == expected_utc
    assert server_to_utc(server, "fundednext") == expected_utc


def test_server_to_utc_unknown_broker_raises() -> None:
    with pytest.raises(ServerClockError, match="unknown broker"):
        server_to_utc(datetime(2026, 1, 9, 15, 30), "not-a-broker")


def test_server_to_utc_rejects_aware_input() -> None:
    with pytest.raises(ServerClockError, match="naive"):
        server_to_utc(datetime(2026, 1, 9, 15, 30, tzinfo=UTC), "vantage")


def test_server_to_utc_rejects_ambiguous_fall_back_time() -> None:
    # Server 22:30 -> NY 01:30 on 2026-11-01, which occurs twice.
    with pytest.raises(ServerClockError, match="ambiguous"):
        server_to_utc(datetime(2026, 11, 1, 8, 30), "vantage")


def test_every_configured_broker_has_a_clock_rule() -> None:
    from mt5_arch.brokers import list_broker_profiles

    rules = load_server_tz_rules()
    for profile in list_broker_profiles():
        assert profile.name in rules, f"missing server_tz_rule for {profile.name}"
        assert rules[profile.name] == ("America/New_York", 7)


def test_cli_calendar_filters_and_json(tmp_path: Path, capsys: pytest.CaptureFixture[str]) -> None:
    path = _write(tmp_path)
    code = main(
        [
            "calendar",
            "--csv",
            str(path),
            "--country",
            "us",
            "--event-code",
            "nonfarm-payrolls",
            "--from",
            "2026-07-01",
            "--to",
            "2026-07-31",
            "--json",
        ]
    )
    assert code == 0
    out = capsys.readouterr().out
    assert "2026-07-03" in out
    assert "2026.01.09" not in out
    assert "nonfarm-payrolls" in out


def test_cli_calendar_bad_csv_returns_one(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    path = _write(tmp_path, ["1,2,3"])
    code = main(["calendar", "--csv", str(path)])
    assert code == 1
    assert "error:" in capsys.readouterr().err


def test_platform_calendar_imports_no_research_modules() -> None:
    import ast

    source = Path("src/mt5_arch/calendar.py").read_text(encoding="utf-8")
    tree = ast.parse(source)
    imports = {
        node.module
        for node in ast.walk(tree)
        if isinstance(node, ast.ImportFrom) and node.module
    }
    imports |= {
        alias.name
        for node in ast.walk(tree)
        if isinstance(node, ast.Import)
        for alias in node.names
    }
    assert all(
        not module.startswith(("backtest", "live_trader", "fetch_data", "scripts"))
        for module in imports
    )


def test_utf8_event_names_round_trip(tmp_path: Path) -> None:
    row = (
        '5,1004,ecb-speech,"Président & ""Euro, zone"" 日本",EU,EUR,2,0,1,1,0,0,1,1,'
        "2026.07.03 15:30:00,,1,0.25,0.20,0.10,,0"
    )
    rows = load_calendar_csv(_write(tmp_path, [row]))
    assert rows[0].event_name == 'Président & "Euro, zone" 日本'


def test_duplicate_value_id_rejected(tmp_path: Path) -> None:
    dup = ROWS[0].replace("1,1001", "1,1002", 1)  # same value_id 1, different event
    with pytest.raises(CalendarCsvError, match="duplicate value_id"):
        load_calendar_csv(_write(tmp_path, [ROWS[0], dup]))


def test_country_currency_mismatch_rejected(tmp_path: Path) -> None:
    bad = ROWS[1].replace(",US,USD,", ",US,EUR,", 1)
    with pytest.raises(CalendarCsvError, match="currency mismatch"):
        load_calendar_csv(_write(tmp_path, [ROWS[0], bad]))


def test_invalid_country_and_currency_rejected(tmp_path: Path) -> None:
    bad_country = ROWS[0].replace(",US,USD,", ",USA,USD,", 1)
    with pytest.raises(CalendarCsvError, match="invalid country_code"):
        load_calendar_csv(_write(tmp_path, [bad_country]))
    bad_currency = ROWS[0].replace(",US,USD,", ",US,US$,", 1)
    with pytest.raises(CalendarCsvError, match="invalid currency"):
        load_calendar_csv(_write(tmp_path, [bad_currency]))


def test_clock_rule_statuses_gate_research(tmp_path: Path) -> None:
    from mt5_arch.calendar import load_server_clock_rules

    rules = load_server_clock_rules()
    assert rules["vantage"].status == "unverified"
    with pytest.raises(ServerClockError, match="not verified"):
        server_to_utc(datetime(2026, 1, 9, 15, 30), "vantage", require_verified=True)

    def _rules(status: str) -> Path:
        p = tmp_path / f"rules_{status}.json"
        p.write_text(
            '{"_server_tz_rules":{"vantage":{"server_tz_rule":'
            '{"base_tz":"America/New_York","offset_hours":7,"status":"' + status + '"}}}}',
            encoding="utf-8",
        )
        return p

    verified = server_to_utc(
        datetime(2026, 1, 9, 15, 30),
        "vantage",
        rules_path=_rules("verified"),
        require_verified=True,
    )
    assert verified == datetime(2026, 1, 9, 13, 30, tzinfo=UTC)
    with pytest.raises(ServerClockError, match="contradictory"):
        server_to_utc(datetime(2026, 1, 9, 15, 30), "vantage", rules_path=_rules("contradictory"))
    with pytest.raises(ServerClockError, match="invalid clock rule status"):
        load_server_clock_rules(_rules("bogus"))


def test_clock_rule_evidence_identity_is_preserved(tmp_path: Path) -> None:
    from mt5_arch.calendar import load_server_clock_rules

    p = tmp_path / "rules.json"
    p.write_text(
        '{"_server_tz_rules":{"vantage":{"server_tz_rule":'
        '{"base_tz":"America/New_York","offset_hours":7,"status":"verified",'
        '"evidence":"lag-zero-2026-12-01","rule_version":2}}}}',
        encoding="utf-8",
    )
    rule = load_server_clock_rules(p)["vantage"]
    assert rule.status == "verified"
    assert rule.evidence == "lag-zero-2026-12-01"
    assert rule.rule_version == 2
