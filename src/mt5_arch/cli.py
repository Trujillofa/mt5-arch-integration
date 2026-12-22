"""CLI entrypoint: mt5-arch ping | account | symbols | candles | deals."""

from __future__ import annotations

import argparse
import json
import logging
import sys
from collections.abc import Sequence
from dataclasses import asdict
from typing import Any

from mt5_arch import __version__
from mt5_arch.brokers import list_broker_profiles, load_broker_profile
from mt5_arch.client import MT5ArchClient, MT5ArchError
from mt5_arch.config import Settings
from mt5_arch.file_bridge import (
    DEFAULT_DEAL_DUMP_TIMEOUT_SECONDS,
    FileBridgeClient,
    FileBridgeError,
)


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="mt5-arch",
        description="MetaTrader 5 tools for Arch Linux (file bridge or mt5linux/RPyC)",
    )
    parser.add_argument("--version", action="version", version=f"%(prog)s {__version__}")
    parser.add_argument(
        "-v",
        "--verbose",
        action="count",
        default=0,
        help="Increase log verbosity (-v, -vv)",
    )

    common = argparse.ArgumentParser(add_help=False)
    common.add_argument(
        "--json",
        action="store_true",
        help="Emit machine-readable JSON on stdout",
    )

    sub = parser.add_subparsers(dest="command", required=True)

    sub.add_parser("ping", parents=[common], help="Check file-bridge or RPyC connectivity")
    sub.add_parser("account", parents=[common], help="Print account snapshot")
    sub.add_parser(
        "positions",
        parents=[common],
        help="Print open positions (file bridge; read-only)",
    )
    sub.add_parser(
        "mcp",
        help="Run read-only MCP stdio server for AI agents (no orders)",
    )
    sub.add_parser("config", parents=[common], help="Show redacted settings (no secrets)")
    p_brokers = sub.add_parser(
        "brokers",
        parents=[common],
        help="List multi-broker profiles (config/brokers/*.env); no passwords",
    )
    p_brokers.add_argument(
        "name",
        nargs="?",
        default=None,
        help="Optional profile name (e.g. vantage, wsf)",
    )
    p_resolve = sub.add_parser(
        "resolve",
        parents=[common],
        help="Map canonical ↔ broker symbol via config/symbols/registry.json",
    )
    p_resolve.add_argument("broker", help="vantage|fpmarkets|exness|wsf")
    p_resolve.add_argument("symbol", help="Canonical or registered broker symbol")
    p_sym = sub.add_parser("symbols", parents=[common], help="Print symbol specs")
    p_sym.add_argument("symbols", nargs="+", help="Symbol names, e.g. EURUSD XAUUSD")

    p_candles = sub.add_parser("candles", parents=[common], help="Fetch recent OHLCV bars")
    p_candles.add_argument("symbol", help="Symbol name, e.g. EURUSD")
    p_candles.add_argument(
        "--tf",
        "--timeframe",
        dest="timeframe",
        default="H1",
        help="Timeframe (M1, M5, H1, H4, D1, ...). Default: H1",
    )
    p_candles.add_argument(
        "--count",
        type=int,
        default=10,
        help="Number of bars (default: 10)",
    )

    p_deals = sub.add_parser(
        "deals",
        parents=[common],
        help="Read closed-deal dump (file bridge; 14-day window; no orders)",
    )
    p_deals.add_argument(
        "--request",
        action="store_true",
        help=(
            "Touch dump_deals.request and wait for a fresh dump_deals.done "
            "(writes into the live Wine prefix)"
        ),
    )
    p_deals.add_argument(
        "--timeout",
        type=float,
        default=DEFAULT_DEAL_DUMP_TIMEOUT_SECONDS,
        help=(
            "Seconds to wait for dump_deals.done when --request is set "
            f"(default: {DEFAULT_DEAL_DUMP_TIMEOUT_SECONDS:g})"
        ),
    )
    p_calendar = sub.add_parser(
        "calendar",
        parents=[common],
        help="Read an exported MT5 economic-calendar CSV (offline; no terminal)",
    )
    p_calendar.add_argument("--csv", required=True, help="Path to calendar_values CSV")
    p_calendar.add_argument("--country", default=None, help="Filter by country code (e.g. US)")
    p_calendar.add_argument(
        "--event-code", dest="event_code", default=None, help="Filter by event code"
    )
    p_calendar.add_argument(
        "--from", dest="from_", default=None, help="Filter time_server >= from (ISO/date)"
    )
    p_calendar.add_argument(
        "--to", dest="to_", default=None, help="Filter time_server <= to (ISO/date)"
    )

    return parser


def _configure_logging(verbosity: int) -> None:
    level = logging.WARNING
    if verbosity == 1:
        level = logging.INFO
    elif verbosity >= 2:
        level = logging.DEBUG
    logging.basicConfig(
        level=level,
        format="%(asctime)s %(levelname)s %(name)s: %(message)s",
        stream=sys.stderr,
    )


def _print_result(data: Any, *, as_json: bool) -> None:
    if as_json:
        print(json.dumps(data, indent=2, default=str))
        return
    if isinstance(data, dict):
        for key, value in data.items():
            print(f"{key}: {value}")
        return
    if isinstance(data, list):
        for item in data:
            if isinstance(item, dict):
                print("---")
                for key, value in item.items():
                    print(f"  {key}: {value}")
            else:
                print(item)
        return
    print(data)


def cmd_ping(client: Any, as_json: bool) -> int:
    info = client.ping()
    payload = asdict(info)
    # File-bridge under Wine: TERMINAL_CONNECTED is often false while a live trade
    # session is fine. Only infer connected when account money/meta fields look live
    # (currency/leverage/company). login+server alone can be cached while offline.
    if not info.connected:
        try:
            acc = client.account_info()
            login = int(getattr(acc, "login", 0) or 0)
            server = str(getattr(acc, "server", "") or "")
            currency = str(getattr(acc, "currency", "") or "")
            leverage = int(getattr(acc, "leverage", 0) or 0)
            company = str(getattr(acc, "company", "") or "")
            liveish = bool(login and server and (currency or leverage > 0 or company))
            if liveish:
                payload["connected"] = True
                payload["connected_inferred"] = True
                _print_result(payload, as_json=as_json)
                print(
                    "note: TERMINAL_CONNECTED raw=false under Wine; "
                    f"inferred connected via login={login} server={server}",
                    file=sys.stderr,
                )
                return 0
            _print_result(payload, as_json=as_json)
            print(
                "warning: terminal not trade-connected "
                f"(login={login or '—'} server={server or '—'}; "
                "currency/leverage empty). "
                "Run ./scripts/13-force-login-bridge.sh or File→Login in MT5.",
                file=sys.stderr,
            )
            return 2
        except Exception:  # noqa: BLE001
            pass
        _print_result(payload, as_json=as_json)
        print("warning: terminal reports connected=false", file=sys.stderr)
        return 2
    _print_result(payload, as_json=as_json)
    return 0


def cmd_brokers(name: str | None, as_json: bool) -> int:
    """List or show broker profiles from config/brokers/*.env (no MT5 connection)."""
    if name:
        try:
            profile = load_broker_profile(name)
        except FileNotFoundError as exc:
            print(f"error: {exc}", file=sys.stderr)
            return 1
        except ValueError as exc:
            print(f"error: {exc}", file=sys.stderr)
            return 1
        payload = {
            "name": profile.name,
            "path": str(profile.path),
            **profile.as_exports(),
        }
        _print_result(payload, as_json=as_json)
        return 0

    profiles = list_broker_profiles()
    rows = [
        {
            "name": p.name,
            "login": p.login,
            "server": p.server,
            "wineprefix": p.wineprefix,
            "backend": p.backend,
        }
        for p in profiles
    ]
    if as_json:
        _print_result(rows, as_json=True)
        return 0
    if not rows:
        print("no broker profiles under config/brokers/*.env", file=sys.stderr)
        return 1
    for row in rows:
        print(
            f"{row['name']}: login={row['login']} server={row['server']!r} "
            f"prefix={row['wineprefix']}"
        )
    print(
        "note: one MT5 process ≠ every broker; see docs/MULTI-BROKER-MT5.md",
        file=sys.stderr,
    )
    return 0


def cmd_resolve(broker: str, symbol: str, as_json: bool) -> int:
    from mt5_arch.symbol_registry import SymbolRegistryError, load_registry, resolve

    try:
        mapping = resolve(load_registry(), broker, symbol)
    except SymbolRegistryError as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 1
    payload = {
        "broker": mapping.broker,
        "canonical": mapping.canonical,
        "broker_symbol": mapping.broker_symbol,
        "expect": mapping.expect,
    }
    _print_result(payload, as_json=as_json)
    return 0


def cmd_account(client: Any, as_json: bool) -> int:
    account = client.account_info(allow_cached=True)
    payload = asdict(account)
    _print_result(payload, as_json=as_json)
    # Surface offline/cached sessions: login present but no money meta fields
    if (
        int(account.login or 0) > 0
        and not (account.currency or account.leverage > 0 or account.company)
        and float(account.balance or 0) == 0.0
    ):
        print(
            "warning: account looks offline/cached "
            "(balance=0, empty currency/leverage). "
            "Not a real funded session until MT5 trade-server auth succeeds.",
            file=sys.stderr,
        )
        return 2
    return 0


def cmd_symbols(client: Any, symbols: Sequence[str], as_json: bool) -> int:
    rows = [asdict(client.symbol_info(s)) for s in symbols]
    _print_result(rows if len(rows) > 1 else rows[0], as_json=as_json)
    return 0


def cmd_candles(
    client: Any,
    symbol: str,
    timeframe: str,
    count: int,
    as_json: bool,
) -> int:
    result = client.copy_rates(symbol, timeframe=timeframe, count=count)
    payload = {
        "symbol": result.symbol,
        "timeframe": result.timeframe,
        "candles": [asdict(c) for c in result.candles],
    }
    if as_json:
        _print_result(payload, as_json=True)
        return 0
    print(f"{result.symbol} {result.timeframe} ({len(result.candles)} bars)")
    print(f"{'time':<28} {'open':>12} {'high':>12} {'low':>12} {'close':>12} {'vol':>10}")
    for c in result.candles:
        print(
            f"{c.time:<28} {c.open:>12.5f} {c.high:>12.5f} "
            f"{c.low:>12.5f} {c.close:>12.5f} {c.volume:>10.0f}"
        )
    return 0


def cmd_calendar(
    csv_path: str,
    country: str | None,
    event_code: str | None,
    from_: str | None,
    to_: str | None,
    as_json: bool,
) -> int:
    from datetime import datetime

    from mt5_arch.calendar import CalendarCsvError, load_calendar_csv

    def _parse_bound(value: str, *, end_of_day: bool) -> datetime:
        text = value.strip()
        parsed = datetime.fromisoformat(text)
        if len(text) == 10 and end_of_day:
            parsed = parsed.replace(hour=23, minute=59, second=59, microsecond=999999)
        return parsed

    try:
        start = _parse_bound(from_, end_of_day=False) if from_ else None
        end = _parse_bound(to_, end_of_day=True) if to_ else None
        rows = load_calendar_csv(csv_path)
    except (OSError, ValueError, CalendarCsvError) as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 1

    country_key = country.strip().upper() if country else None
    code_key = event_code.strip().lower() if event_code else None
    filtered = []
    for row in rows:
        if country_key and row.country_code.upper() != country_key:
            continue
        if code_key and row.event_code.lower() != code_key:
            continue
        if start and row.time_server < start:
            continue
        if end and row.time_server > end:
            continue
        filtered.append(row)

    payload = [row.model_dump(mode="json") for row in filtered]
    if as_json:
        _print_result(payload, as_json=True)
        return 0
    print(f"calendar rows {len(filtered)} (time_server = trade-server wall clock, not UTC)")
    print(
        f"{'time_server':<20} {'country':<8} {'currency':<8} {'importance':>10} "
        f"{'event_code':<28} {'actual':>10} {'forecast':>10} {'prev':>10} event_name"
    )
    for row in filtered:
        actual = "" if row.actual is None else f"{row.actual:g}"
        forecast = "" if row.forecast is None else f"{row.forecast:g}"
        prev = "" if row.prev is None else f"{row.prev:g}"
        print(
            f"{row.time_server.strftime('%Y-%m-%d %H:%M'):<20} {row.country_code:<8} "
            f"{row.currency:<8} {row.importance:>10} {row.event_code:<28} "
            f"{actual:>10} {forecast:>10} {prev:>10} {row.event_name}"
        )
    return 0


def cmd_positions(client: Any, as_json: bool) -> int:
    if not isinstance(client, FileBridgeClient):
        print("error: positions is file-bridge only (set MT5_BACKEND=file)", file=sys.stderr)
        return 1
    rows = client.positions()
    payload = {"count": len(rows), "positions": [asdict(p) for p in rows]}
    if as_json:
        _print_result(payload, as_json=True)
        return 0
    print(f"positions {len(rows)}")
    print(
        f"{'ticket':>10} {'symbol':<10} {'side':<5} {'vol':>8} "
        f"{'open':>12} {'sl':>12} {'tp':>12} {'profit':>10}"
    )
    for p in rows:
        print(
            f"{p.ticket:>10} {p.symbol:<10} {p.side:<5} {p.volume:>8.4f} "
            f"{p.open_price:>12.5f} {p.stop_loss:>12.5f} "
            f"{p.take_profit:>12.5f} {p.profit:>10.2f}"
        )
    return 0


def cmd_deals(client: Any, as_json: bool, *, request: bool, timeout: float) -> int:
    if not isinstance(client, FileBridgeClient):
        print("error: deals is file-bridge only (set MT5_BACKEND=file)", file=sys.stderr)
        return 1
    rows = client.request_deals(timeout=timeout) if request else client.deals()
    payload = {
        "count": len(rows),
        "time_basis": "trade_server",
        "deals": [asdict(d) for d in rows],
    }
    if as_json:
        _print_result(payload, as_json=True)
        return 0
    print(f"deals {len(rows)} (time_basis=trade_server)")
    print(
        f"{'time':<20} {'id':>8} {'symbol':<10} {'type':<6} {'entry':<6} "
        f"{'vol':>8} {'price':>12} {'profit':>10} comment"
    )
    for d in rows:
        print(
            f"{d.time:<20} {d.deal_id:>8} {d.symbol:<10} {d.type:<6} {d.entry:<6} "
            f"{d.volume:>8.4f} {d.price:>12.5f} {d.profit:>10.2f} {d.comment}"
        )
    return 0


def _open_client(settings: Settings) -> Any:
    backend = (settings.mt5_backend or "file").strip().lower()
    if backend in {"file", "ea", "bridge"}:
        return FileBridgeClient(
            bridge_dir=settings.mt5_bridge_dir,
            max_age_seconds=settings.mt5_bridge_max_age,
            wineprefix=settings.wineprefix,
            broker=settings.broker,
        )
    if backend in {"rpyc", "mt5linux", "ipc"}:
        return MT5ArchClient(settings)
    raise MT5ArchError(f"Unknown MT5_BACKEND={settings.mt5_backend!r} (use file|rpyc)")


def main(argv: Sequence[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(list(argv) if argv is not None else None)
    _configure_logging(args.verbose)
    settings = Settings()

    if args.command == "mcp":
        from mt5_arch.mcp_server import run_stdio_server

        return run_stdio_server(settings)

    if args.command == "config":
        _print_result(settings.redacted_summary(), as_json=args.json)
        return 0

    if args.command == "brokers":
        return cmd_brokers(getattr(args, "name", None), args.json)

    if args.command == "resolve":
        return cmd_resolve(args.broker, args.symbol, args.json)

    if args.command == "calendar":
        return cmd_calendar(
            args.csv,
            args.country,
            args.event_code,
            args.from_,
            args.to_,
            args.json,
        )

    try:
        client = _open_client(settings)
        # Context manager only for RPyC client
        if isinstance(client, MT5ArchClient):
            client = client.__enter__()
            try:
                return _dispatch(args, client)
            finally:
                client.__exit__(None, None, None)
        return _dispatch(args, client)
    except (MT5ArchError, FileBridgeError) as exc:
        print(f"error: {exc}", file=sys.stderr)
        if isinstance(exc, FileBridgeError):
            print(
                "hint: ./scripts/06-install-file-bridge.sh then attach EA + green Algo Trading",
                file=sys.stderr,
            )
        return 1
    except ConnectionError as exc:
        print(
            f"error: cannot reach mt5server at "
            f"{settings.mt5_rpyc_host}:{settings.mt5_rpyc_port}: {exc}\n"
            "hint: start the terminal and ./scripts/05-start-mt5server.sh "
            "or set MT5_BACKEND=file",
            file=sys.stderr,
        )
        return 1
    except OSError as exc:
        print(
            f"error: connection failed ({exc})\n"
            "hint: use MT5_BACKEND=file (default) with the MQL5 EA bridge",
            file=sys.stderr,
        )
        return 1
    except Exception as exc:  # noqa: BLE001
        logging.getLogger(__name__).exception("unexpected error")
        print(f"error: {exc}", file=sys.stderr)
        return 1


def _dispatch(args: argparse.Namespace, client: Any) -> int:
    if args.command == "ping":
        return cmd_ping(client, args.json)
    if args.command == "account":
        return cmd_account(client, args.json)
    if args.command == "positions":
        return cmd_positions(client, args.json)
    if args.command == "symbols":
        return cmd_symbols(client, args.symbols, args.json)
    if args.command == "candles":
        return cmd_candles(
            client,
            args.symbol,
            args.timeframe,
            args.count,
            args.json,
        )
    if args.command == "deals":
        return cmd_deals(
            client,
            args.json,
            request=args.request,
            timeout=args.timeout,
        )
    print(f"error: unknown command {args.command!r}", file=sys.stderr)
    return 2


if __name__ == "__main__":
    raise SystemExit(main())
