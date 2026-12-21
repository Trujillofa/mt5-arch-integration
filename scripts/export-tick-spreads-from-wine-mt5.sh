#!/usr/bin/env bash
# Export real tick spreads from ONE Wine MT5 prefix (read-only, no orders).
# Copies CSV + completion manifest to results/broker_costs/exports/<broker>/.
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib.sh
source "$SCRIPT_DIR/lib.sh"
load_dotenv
export_wine_env
require_cmd wine
require_cmd python3
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
# shellcheck source=lib_exporter.sh
source "$SCRIPT_DIR/lib_exporter.sh"

SYMBOLS="${SYMBOLS:-AUDUSD,EURGBP,EURJPY,EURUSD,GBPJPY,GBPUSD,NZDJPY,NZDUSD,USDCAD,USDCHF,USDJPY,XAUUSD}"
DAYS="${DAYS:-60}"
TIMEOUT_S="${TIMEOUT_S:-900}"
MAXBARS="${MAXBARS:-100000}"

WINEPREFIX="$(readlink -f "${WINEPREFIX:-$HOME/.mt5}")"
export WINEPREFIX
BROKER="${BROKER:-}"
if [[ -z "$BROKER" ]]; then
  case "$WINEPREFIX" in
    *mt5-vantage*) BROKER=vantage ;;
    *mt5-fpmarkets*) BROKER=fpmarkets ;;
    *mt5-exness*) BROKER=exness ;;
    *mt5-wsf*) BROKER=wsf ;;
    *mt5-fundednext*) BROKER=fundednext ;;
    *mt5-ftmo*) BROKER=ftmo ;;
    *mt5-alphacapital*) BROKER=alphacapital ;;
    *mt5-fundingpips*) BROKER=fundingpips ;;
    *mt5-neomaa*) BROKER=neomaa ;;
    *mt5-fortraders*) BROKER=fortraders ;;
  esac
fi
[[ -n "$BROKER" ]] || die "set BROKER=<name>"
export BROKER
info "WINEPREFIX=$WINEPREFIX broker=$BROKER"

T64="$(find_terminal64)"
[[ -n "$T64" && -f "$T64" ]] || die "terminal64 not found under WINEPREFIX=$WINEPREFIX"
MT5_DIR="$(dirname "$T64")"
[[ -f "$MT5_DIR/MetaEditor64.exe" ]] || die "MetaEditor64.exe missing in $MT5_DIR"

exporter_acquire_lock "$WINEPREFIX"
exporter_prepare_prefix "$WINEPREFIX"
PRE_EXPORT_PIDS="$(exporter_snapshot_pids "$WINEPREFIX")"

mkdir -p "$MT5_DIR/MQL5/Scripts" "$MT5_DIR/MQL5/Include" "$MT5_DIR/MQL5/Presets" "$MT5_DIR/MQL5/Files/mt5_arch/costs"
cp -f "$REPO_ROOT/mql5/Include/FxSymbolRegistry.mqh" "$MT5_DIR/MQL5/Include/"
cp -f "$REPO_ROOT/mql5/Scripts/ExportTickSpreads.mq5" "$MT5_DIR/MQL5/Scripts/"
ME="$MT5_DIR/MetaEditor64.exe"
info "Compiling ExportTickSpreads.mq5..."
( cd "$MT5_DIR/MQL5/Scripts" && wine "$ME" /compile:"ExportTickSpreads.mq5" /log >/dev/null 2>&1 || true )
[[ -f "$MT5_DIR/MQL5/Scripts/ExportTickSpreads.ex5" ]] || die "compile failed — open MetaEditor log"

LOGIN=$(python3 - "$MT5_DIR/Config/common.ini" <<'PY'
import sys
from pathlib import Path
raw = Path(sys.argv[1]).read_bytes()
text = raw.decode("utf-16-le", "replace")
for line in text.replace("\r", "").split("\n"):
    if line.startswith("Login="):
        print(line.split("=", 1)[1].strip())
        break
PY
)
SERVER=$(python3 - "$MT5_DIR/Config/common.ini" <<'PY'
import sys
from pathlib import Path
raw = Path(sys.argv[1]).read_bytes()
text = raw.decode("utf-16-le", "replace")
for line in text.replace("\r", "").split("\n"):
    if line.startswith("Server="):
        print(line.split("=", 1)[1].strip())
        break
PY
)
[[ -n "$LOGIN" && -n "$SERVER" ]] || die "could not read Login/Server from common.ini"
if [[ -n "${EXPECT_LOGIN:-}" ]]; then
  [[ "$LOGIN" == "$EXPECT_LOGIN" ]] || die "login mismatch: common.ini=$LOGIN expected=$EXPECT_LOGIN"
fi
if [[ -n "${EXPECT_SERVER:-}" ]]; then
  [[ "$SERVER" == "$EXPECT_SERVER" ]] || die "server mismatch: common.ini=$SERVER expected=$EXPECT_SERVER"
fi

OUT_DIR="$MT5_DIR/MQL5/Files/mt5_arch/costs"
mkdir -p "$OUT_DIR"
RUN_ID="$(python3 -c 'import uuid; print(uuid.uuid4().hex)')"
CONFIG_NAME="export_ticks_${RUN_ID}.ini"
EXPORT_MARK_START="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
PRE_EXPORT_EPOCH=$(date +%s)
PRE_EXPORT_EPOCH=$((PRE_EXPORT_EPOCH - 1))

ARCHIVE="$OUT_DIR/_stale_$(date -u +%Y%m%dT%H%M%SZ)_$RUN_ID"
for f in "$OUT_DIR"/tick_spreads_*.csv "$OUT_DIR/tick_spreads_complete.json" "$OUT_DIR/export_ticks_challenge.json"; do
  [[ -f "$f" ]] || continue
  mkdir -p "$ARCHIVE"
  mv -f "$f" "$ARCHIVE/"
done

python3 - "$OUT_DIR" "$RUN_ID" "$BROKER" "$SYMBOLS" "$DAYS" <<'PY'
import json, sys
from datetime import datetime, timezone
from pathlib import Path

out = Path(sys.argv[1])
run_id, broker, symbols_raw, days = sys.argv[2:6]
challenge = {
    "run_id": run_id,
    "broker": broker,
    "symbols": [s.strip() for s in symbols_raw.split(",") if s.strip()],
    "days": int(days),
    "issued_utc": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
}
(out / "export_ticks_challenge.json").write_text(json.dumps(challenge, separators=(",", ":")) + "\n")
print("challenge", run_id, broker)
PY

python3 - "$MT5_DIR" "$LOGIN" "$SERVER" "$BROKER" "$SYMBOLS" "$DAYS" "$MAXBARS" "$CONFIG_NAME" <<'PY'
import sys
from pathlib import Path

mt5 = Path(sys.argv[1])
login, server, broker, symbols, days, maxbars, config_name = sys.argv[2:9]
text = f"""[Common]
Login={login}
Server={server}
ProxyEnable=0
KeepPrivate=1
NewsEnable=0
CertInstall=1
[Charts]
MaxBars={maxbars}
PreloadCharts=1
[Experts]
AllowLiveTrading=0
Enabled=1
[StartUp]
Script=ExportTickSpreads
Symbol=XAUUSD
Period=H1
ScriptParameters=ExportTickSpreads.set
ShutdownTerminal=1
""".replace("\n", "\r\n")
(mt5 / config_name).write_bytes(text.encode("ascii"))

set_body = f"""InpBroker={broker}
InpSymbols={symbols}
InpDays={days}
InpOutDir=mt5_arch\\\\costs
InpChallengeFile=mt5_arch\\\\costs\\\\export_ticks_challenge.json
"""
preset_dir = mt5 / "MQL5" / "Presets"
preset_dir.mkdir(parents=True, exist_ok=True)
tmp_set = preset_dir / ".ExportTickSpreads.set.tmp"
tmp_set.write_bytes("\ufeff".encode("utf-16-le") + set_body.encode("utf-16-le"))
tmp_set.replace(preset_dir / "ExportTickSpreads.set")
(preset_dir / "ExportTickSpreads.set").chmod(0o644)
print("ini/set ok")
PY

info "Running tick-spread export (timeout ${TIMEOUT_S}s) run_id=$RUN_ID ..."
RUN_START_TICKS="$(exporter_run_start_ticks)"
cd "$MT5_DIR"
export WINEDEBUG=-all WINEDLLOVERRIDES="${WINEDLLOVERRIDES:-d3d11=b;d3d12=b;dxgi=b}"
set +e
export_no_xi2_preload
timeout "$TIMEOUT_S" wine ./terminal64.exe /portable "/config:${CONFIG_NAME}"
rc=$?
set -e
info "wine exit_code=$rc"
exporter_cleanup_own_terminals "$WINEPREFIX" "$PRE_EXPORT_PIDS" "$CONFIG_NAME" "$RUN_START_TICKS"
EXPORT_MARK_END="$(date -u +%Y-%m-%dT%H:%M:%SZ)"

python3 - "$OUT_DIR" "$REPO_ROOT" "$RUN_ID" "$LOGIN" "$SERVER" "$BROKER" "$WINEPREFIX" "$MT5_DIR" "$PRE_EXPORT_EPOCH" "$rc" "$EXPORT_MARK_START" "$EXPORT_MARK_END" <<'PY'
import hashlib, json, sys
from pathlib import Path

(out_dir, repo_root, run_id, login, server, broker, wineprefix, mt5_dir,
 pre, rc, started, finished) = sys.argv[1:13]
out = Path(out_dir)
repo = Path(repo_root)
pre = int(pre)
rc = int(rc)
errs = []

complete_path = out / "tick_spreads_complete.json"
complete = {}
if not complete_path.is_file():
    errs.append("missing_tick_spreads_complete.json")
elif int(complete_path.stat().st_mtime) < pre:
    errs.append("stale_tick_spreads_complete.json")
else:
    try:
        complete = json.loads(complete_path.read_text())
    except json.JSONDecodeError as exc:
        errs.append(f"completion_json_error:{exc}")

if complete:
    if complete.get("schema_version") != 1:
        errs.append("schema_version_mismatch")
    if complete.get("exporter_version") != "1.0.0":
        errs.append("exporter_version_mismatch")
    if complete.get("clock_rule") != "America/New_York+7h":
        errs.append("clock_rule_mismatch")
    if complete.get("clock_rule_version") != 1:
        errs.append("clock_rule_version_mismatch")
    if complete.get("copy_errors") != 0:
        errs.append("complete_copy_errors")
    if complete.get("failed_days") != 0:
        errs.append("complete_failed_days")
    if complete.get("weekday_zero_days") != 0:
        errs.append("complete_weekday_zero_days")
    if complete.get("invalid_quotes") != 0:
        errs.append("complete_invalid_quotes")
    if complete.get("symbols_skipped") != []:
        errs.append("complete_symbols_skipped")
    if not isinstance(complete.get("coverage"), list) or not complete.get("coverage"):
        errs.append("complete_missing_coverage")
    if not complete.get("ok"):
        errs.append("complete_ok_false")
    if not complete.get("terminal_connected"):
        errs.append("complete_not_connected")
    if complete.get("run_id") != run_id:
        errs.append("run_id_mismatch")
    if str(complete.get("account_login")) != str(login):
        errs.append("account_login_mismatch")
    if complete.get("account_server") != server:
        errs.append("account_server_mismatch")
    if complete.get("broker") != broker:
        errs.append("complete_broker_mismatch")
    if "challenge_echo" not in complete:
        errs.append("complete_missing_challenge_echo")
    else:
        ch_path = out / "export_ticks_challenge.json"
        try:
            challenge = json.loads(ch_path.read_text())
            echo_raw = complete.get("challenge_echo")
            echo = json.loads(echo_raw) if isinstance(echo_raw, str) else echo_raw
        except (OSError, json.JSONDecodeError) as exc:
            errs.append(f"challenge_error:{exc}")
            challenge, echo = None, None
        if isinstance(challenge, dict) and isinstance(echo, dict):
            for key in ("run_id", "broker", "symbols", "days"):
                if challenge.get(key) != echo.get(key):
                    errs.append(f"challenge_echo_mismatch:{key}")
        elif challenge is not None:
            errs.append("challenge_echo_not_object")
    if not isinstance(complete.get("rows"), int) or complete.get("rows", 0) <= 0:
        errs.append("complete_rows_not_positive")

csv_name = complete.get("csv_file") if complete else ""
csv_path = out / csv_name if csv_name else None
sha = ""
if csv_path is None or not csv_path.is_file():
    errs.append("missing_csv")
elif int(csv_path.stat().st_mtime) < pre:
    errs.append("stale_csv")
elif csv_path.stat().st_size < 100:
    errs.append("tiny_csv")
else:
    sha = hashlib.sha256(csv_path.read_bytes()).hexdigest()
    if complete.get("csv_sha256") != sha:
        errs.append("csv_sha256_mismatch")
    try:
        csv_lines = csv_path.read_text(encoding="utf-8-sig").splitlines()
    except UnicodeDecodeError as exc:
        errs.append(f"csv_utf8_error:{exc}")
        csv_lines = []
    if csv_lines:
        expected_header = (
            "symbol,broker_symbol,weekday,utc_hour,tick_count,mean_bid,"
            "mean_spread_points,median_spread_points,p90_spread_points,"
            "mean_spread_pips,median_spread_pips,p90_spread_pips,digits,point,contract_size"
        )
        if csv_lines[0] != expected_header:
            errs.append(f"csv_header_mismatch:{csv_lines[0]!r}")
        data_rows = sum(1 for line in csv_lines[1:] if line.strip())
        if isinstance(complete.get("rows"), int) and data_rows != complete["rows"]:
            errs.append(f"csv_row_count_mismatch:{data_rows}!={complete['rows']}")
    else:
        errs.append("csv_empty")

hist_name = complete.get("hist_file") if complete else ""
hist_path = out / Path(hist_name).name if hist_name else None
if hist_path is None or not hist_path.is_file():
    errs.append("missing_hist_csv")
elif int(hist_path.stat().st_mtime) < pre:
    errs.append("stale_hist_csv")
else:
    hist_sha = hashlib.sha256(hist_path.read_bytes()).hexdigest()
    if complete.get("hist_sha256") != hist_sha:
        errs.append("hist_sha256_mismatch")
    try:
        hist_lines = hist_path.read_text(encoding="utf-8-sig").splitlines()
    except UnicodeDecodeError as exc:
        errs.append(f"hist_utf8_error:{exc}")
        hist_lines = []
    if hist_lines:
        expected_hist_header = (
            "symbol,broker_symbol,weekday,utc_hour,spread_bin_points,spread_bin_pips,count"
        )
        if hist_lines[0] != expected_hist_header:
            errs.append(f"hist_header_mismatch:{hist_lines[0]!r}")
        hist_data_rows = sum(1 for line in hist_lines[1:] if line.strip())
        if isinstance(complete.get("hist_rows"), int) and hist_data_rows != complete["hist_rows"]:
            errs.append(f"hist_row_count_mismatch:{hist_data_rows}!={complete['hist_rows']}")
    else:
        errs.append("hist_empty")

if errs:
    print("EXPORT_FAIL:", "; ".join(errs), file=sys.stderr)
    sys.exit(2)

dest_dir = repo / "results" / "broker_costs" / "exports" / broker
dest_dir.mkdir(parents=True, exist_ok=True)
dest_csv = dest_dir / f"{csv_path.stem}_{run_id}{csv_path.suffix}"
tmp_csv = dest_csv.with_name(f".{dest_csv.name}.{run_id}.tmp")
tmp_csv.write_bytes(csv_path.read_bytes())
tmp_csv.replace(dest_csv)
dest_hist = dest_dir / f"{hist_path.stem}_{run_id}{hist_path.suffix}"
tmp_hist = dest_hist.with_name(f".{dest_hist.name}.{run_id}.tmp")
tmp_hist.write_bytes(hist_path.read_bytes())
tmp_hist.replace(dest_hist)
manifest = dict(complete)
manifest.pop("shell_login", None)
manifest.pop("account_login", None)
manifest.update({
    "schema_version": 1,
    "exporter_version": "1.0.0",
    "shell_login_redacted": True,
    "shell_server": server,
    "wineprefix": wineprefix,
    "mt5_dir": mt5_dir,
    "wine_exit_code": rc,
    "export_started_utc": started,
    "export_finished_utc": finished,
    "source_csv_file": complete.get("csv_file"),
    "csv_file": dest_csv.name,
    "csv_path": str(csv_path),
    "csv_copy": str(dest_csv),
    "source_hist_file": complete.get("hist_file"),
    "hist_file": dest_hist.name,
    "hist_path": str(hist_path),
    "hist_copy": str(dest_hist),
})
dest_manifest = dest_dir / "tick_spreads_complete.json"
if dest_manifest.exists():
    archive = dest_dir / "_stale"
    archive.mkdir(exist_ok=True)
    old = archive / f"tick_spreads_complete_{run_id}.json"
    old.write_bytes(dest_manifest.read_bytes())
tmp_manifest = dest_manifest.with_name(f".{dest_manifest.name}.{run_id}.tmp")
tmp_manifest.write_text(json.dumps(manifest, indent=2) + "\n")
tmp_manifest.replace(dest_manifest)
print(json.dumps({
    "ok": True,
    "broker": broker,
    "rows": complete.get("rows"),
    "csv_copy": str(dest_csv),
    "manifest": str(dest_manifest),
}, indent=2))
PY

info "Tick spread export verified under results/broker_costs/exports/$BROKER/."
