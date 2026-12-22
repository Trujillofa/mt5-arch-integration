#!/usr/bin/env bash
# Export MetaQuotes economic-calendar history from ONE Wine MT5 prefix.
# Read-only: CalendarValueHistory only, no OrderSend. time_server is server wall.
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

COUNTRIES="${COUNTRIES:-US,EU,GB,JP,AU,CA,CH,NZ,CN}"
FROM_DATE="${FROM_DATE:-2015.01.01 00:00:00}"
TO_DATE="${TO_DATE:-}"
MIN_IMPORTANCE="${MIN_IMPORTANCE:-2}"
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

mkdir -p "$MT5_DIR/MQL5/Scripts" "$MT5_DIR/MQL5/Presets" "$MT5_DIR/MQL5/Files/mt5_arch/calendar"
cp -f "$REPO_ROOT/mql5/Scripts/ExportEconomicCalendar.mq5" "$MT5_DIR/MQL5/Scripts/"
ME="$MT5_DIR/MetaEditor64.exe"
info "Compiling ExportEconomicCalendar.mq5..."
( cd "$MT5_DIR/MQL5/Scripts" && wine "$ME" /compile:"ExportEconomicCalendar.mq5" /log >/dev/null 2>&1 || true )
[[ -f "$MT5_DIR/MQL5/Scripts/ExportEconomicCalendar.ex5" ]] || die "compile failed — open MetaEditor log"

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

OUT_DIR="$MT5_DIR/MQL5/Files/mt5_arch/calendar"
mkdir -p "$OUT_DIR"
RUN_ID="$(python3 -c 'import uuid; print(uuid.uuid4().hex)')"
CONFIG_NAME="export_calendar_${RUN_ID}.ini"
EXPORT_MARK_START="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
PRE_EXPORT_EPOCH=$(date +%s)
PRE_EXPORT_EPOCH=$((PRE_EXPORT_EPOCH - 1))

ARCHIVE="$OUT_DIR/_stale_$(date -u +%Y%m%dT%H%M%SZ)_$RUN_ID"
for f in "$OUT_DIR"/calendar_values_*.csv "$OUT_DIR/calendar_export_complete.json" "$OUT_DIR/export_calendar_challenge.json"; do
  [[ -f "$f" ]] || continue
  mkdir -p "$ARCHIVE"
  mv -f "$f" "$ARCHIVE/"
done

python3 - "$OUT_DIR" "$RUN_ID" "$BROKER" "$COUNTRIES" "$FROM_DATE" "$TO_DATE" "$MIN_IMPORTANCE" <<'PY'
import json, sys
from datetime import datetime, timezone
from pathlib import Path

out = Path(sys.argv[1])
run_id, broker, countries_raw, from_date, to_date, min_importance = sys.argv[2:8]
challenge = {
    "run_id": run_id,
    "broker": broker,
    "countries": [c.strip() for c in countries_raw.split(",") if c.strip()],
    "from_server": from_date,
    "to_server": to_date or "now",
    "min_importance": int(min_importance),
    "issued_utc": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
}
(out / "export_calendar_challenge.json").write_text(json.dumps(challenge, separators=(",", ":")) + "\n")
print("challenge", run_id, broker)
PY

python3 - "$MT5_DIR" "$OUT_DIR" "$LOGIN" "$SERVER" "$BROKER" "$COUNTRIES" "$FROM_DATE" "$TO_DATE" "$MIN_IMPORTANCE" "$MAXBARS" "$CONFIG_NAME" <<'PY'
import sys
from pathlib import Path

mt5 = Path(sys.argv[1])
out_dir = sys.argv[2]
login, server, broker, countries, from_date, to_date, min_importance, maxbars, config_name = sys.argv[3:12]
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
Script=ExportEconomicCalendar
Symbol=XAUUSD
Period=H1
ScriptParameters=ExportEconomicCalendar.set
ShutdownTerminal=1
""".replace("\n", "\r\n")
(mt5 / config_name).write_bytes(text.encode("ascii"))

set_body = f"""InpBroker={broker}
InpCountries={countries}
InpFrom={from_date}
InpMinImportance={min_importance}
InpOutDir=mt5_arch\\\\calendar
InpChallengeFile=mt5_arch\\\\calendar\\\\export_calendar_challenge.json
"""
if to_date.strip():
    set_body += f"InpTo={to_date.strip()}\n"
preset_dir = mt5 / "MQL5" / "Presets"
preset_dir.mkdir(parents=True, exist_ok=True)
tmp_set = preset_dir / ".ExportEconomicCalendar.set.tmp"
tmp_set.write_bytes("\ufeff".encode("utf-16-le") + set_body.encode("utf-16-le"))
tmp_set.replace(preset_dir / "ExportEconomicCalendar.set")
(preset_dir / "ExportEconomicCalendar.set").chmod(0o644)
print("ini/set ok")
PY

info "Running calendar export (timeout ${TIMEOUT_S}s) run_id=$RUN_ID ..."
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
import csv, hashlib, io, json, sys
from pathlib import Path

(out_dir, repo_root, run_id, login, server, broker, wineprefix, mt5_dir,
 pre, rc, started, finished) = sys.argv[1:13]
out = Path(out_dir)
repo = Path(repo_root)
pre = int(pre)
rc = int(rc)
errs = []

complete_path = out / "calendar_export_complete.json"
if not complete_path.is_file():
    errs.append("missing_calendar_export_complete.json")
    complete = {}
elif int(complete_path.stat().st_mtime) < pre:
    errs.append("stale_calendar_export_complete.json")
    complete = {}
else:
    try:
        complete = json.loads(complete_path.read_text())
    except json.JSONDecodeError as exc:
        errs.append(f"completion_json_error:{exc}")
        complete = {}

if complete:
    if complete.get("schema_version") != 1:
        errs.append("schema_version_mismatch")
    if complete.get("exporter_version") != "1.0.0":
        errs.append("exporter_version_mismatch")
    if complete.get("clock_rule") != "America/New_York+7h":
        errs.append("clock_rule_mismatch")
    if complete.get("clock_rule_version") != 1:
        errs.append("clock_rule_version_mismatch")
    if complete.get("failed_queries") != 0:
        errs.append("complete_failed_queries")
    if complete.get("metadata_missing") != 0:
        errs.append("complete_metadata_missing")
    if complete.get("countries_missing") != []:
        errs.append("complete_countries_missing")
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
        ch_path = out / "export_calendar_challenge.json"
        try:
            challenge = json.loads(ch_path.read_text())
        except (OSError, json.JSONDecodeError) as exc:
            errs.append(f"challenge_read_error:{exc}")
            challenge = None
        echo_raw = complete.get("challenge_echo")
        try:
            echo = json.loads(echo_raw) if isinstance(echo_raw, str) else echo_raw
        except json.JSONDecodeError:
            errs.append("challenge_echo_unparseable")
            echo = None
        if isinstance(challenge, dict) and isinstance(echo, dict):
            for key in ("run_id", "broker", "countries", "from_server", "to_server", "min_importance"):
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
        csv_text = csv_path.read_text(encoding="utf-8-sig")
        csv_records = list(csv.reader(io.StringIO(csv_text, newline="")))
    except (UnicodeDecodeError, csv.Error) as exc:
        errs.append(f"csv_parse_error:{exc}")
        csv_records = []
    if csv_records:
        header = ",".join(csv_records[0])
        expected_header = (
            "value_id,event_id,event_code,event_name,country_code,currency,importance,"
            "event_type,sector,frequency,time_mode,unit,multiplier,digits,time_server,"
            "period,revision,actual,forecast,prev,revised_prev,impact_type"
        )
        if header != expected_header:
            errs.append(f"csv_header_mismatch:{header!r}")
        data_records = [
            row for row in csv_records[1:] if row and any(cell.strip() for cell in row)
        ]
        if any(len(row) != len(csv_records[0]) for row in data_records):
            errs.append("csv_row_width_mismatch")
        if isinstance(complete.get("rows"), int) and len(data_records) != complete["rows"]:
            errs.append(f"csv_row_count_mismatch:{len(data_records)}!={complete['rows']}")
    else:
        errs.append("csv_empty")

if errs:
    print("EXPORT_FAIL:", "; ".join(errs), file=sys.stderr)
    sys.exit(2)

results_dir = repo / "results" / "calendar"
broker_dir = results_dir / broker
manifest_dir = results_dir / "manifests"
broker_dir.mkdir(parents=True, exist_ok=True)
manifest_dir.mkdir(parents=True, exist_ok=True)
dest_csv = broker_dir / f"{csv_path.stem}_{run_id}{csv_path.suffix}"
tmp_csv = dest_csv.with_name(f".{dest_csv.name}.{run_id}.tmp")
tmp_csv.write_bytes(csv_path.read_bytes())
tmp_csv.replace(dest_csv)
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
    "csv_sha256": sha,
})
manifest_path = manifest_dir / f"{broker}_{run_id}.json"
tmp_manifest = manifest_path.with_name(f".{manifest_path.name}.{run_id}.tmp")
tmp_manifest.write_text(json.dumps(manifest, indent=2) + "\n")
tmp_manifest.replace(manifest_path)
print(json.dumps({
    "ok": True,
    "broker": broker,
    "rows": complete.get("rows"),
    "csv_copy": str(dest_csv),
    "manifest": str(manifest_path),
}, indent=2))
PY

info "Calendar export verified. Manifest under results/calendar/manifests/ (commit only manifests)."
