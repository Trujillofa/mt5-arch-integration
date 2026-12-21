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

mkdir -p "$MT5_DIR/MQL5/Scripts" "$MT5_DIR/MQL5/Presets" "$MT5_DIR/MQL5/Files/mt5_arch/calendar"
cp -f "$REPO_ROOT/mql5/Scripts/ExportEconomicCalendar.mq5" "$MT5_DIR/MQL5/Scripts/"
ME="$MT5_DIR/MetaEditor64.exe"
info "Compiling ExportEconomicCalendar.mq5..."
( cd "$MT5_DIR/MQL5/Scripts" && wine "$ME" /compile:"ExportEconomicCalendar.mq5" /log >/dev/null 2>&1 || true )
[[ -f "$MT5_DIR/MQL5/Scripts/ExportEconomicCalendar.ex5" ]] || die "compile failed — open MetaEditor log"

kill_prefix_terminals() {
  python3 - <<'PY'
import os, signal, time
from pathlib import Path

want = Path(os.environ["WINEPREFIX"]).resolve()
pids = []
for p in Path("/proc").iterdir():
    if not p.name.isdigit():
        continue
    try:
        cmd = (p / "cmdline").read_bytes().replace(b"\x00", b" ").decode("utf-8", "replace")
        if "terminal64" not in cmd:
            continue
        env = (p / "environ").read_bytes().split(b"\x00")
        wp = ""
        for e in env:
            if e.startswith(b"WINEPREFIX="):
                wp = e.decode("utf-8", "replace").split("=", 1)[1]
                break
        if not wp:
            continue
        if Path(wp).expanduser().resolve() != want:
            continue
        pids.append(int(p.name))
    except (OSError, PermissionError, ValueError):
        continue
for sig in (signal.SIGTERM, signal.SIGKILL):
    for pid in pids:
        try:
            os.kill(pid, sig)
            print(f"sent {sig.name} to prefix terminal pid={pid}")
        except ProcessLookupError:
            pass
    if sig == signal.SIGTERM and pids:
        time.sleep(2)
print(f"prefix_terminal_pids={pids}")
PY
}
info "Stopping terminal64 only in this WINEPREFIX..."
kill_prefix_terminals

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

python3 - "$MT5_DIR" "$OUT_DIR" "$LOGIN" "$SERVER" "$BROKER" "$COUNTRIES" "$FROM_DATE" "$TO_DATE" "$MIN_IMPORTANCE" "$MAXBARS" <<'PY'
import sys
from pathlib import Path

mt5 = Path(sys.argv[1])
out_dir = sys.argv[2]
login, server, broker, countries, from_date, to_date, min_importance, maxbars = sys.argv[3:11]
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
(mt5 / "export_calendar.ini").write_bytes(text.encode("ascii"))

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
cd "$MT5_DIR"
export WINEDEBUG=-all WINEDLLOVERRIDES="${WINEDLLOVERRIDES:-d3d11=b;d3d12=b;dxgi=b}"
set +e
export_no_xi2_preload
timeout "$TIMEOUT_S" wine ./terminal64.exe /portable /config:export_calendar.ini
rc=$?
set -e
info "wine exit_code=$rc"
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
    if not complete.get("ok"):
        errs.append("complete_ok_false")
    if not complete.get("terminal_connected"):
        errs.append("complete_not_connected")
    if complete.get("run_id") != run_id:
        errs.append("run_id_mismatch")
    if not complete.get("account_login"):
        errs.append("complete_missing_account_login")
    if not complete.get("account_server"):
        errs.append("complete_missing_account_server")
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
    header = csv_path.read_text(encoding="utf-8", errors="replace").splitlines()[0]
    expected_header = (
        "value_id,event_id,event_code,event_name,country_code,currency,importance,"
        "event_type,sector,frequency,time_mode,unit,multiplier,digits,time_server,"
        "period,revision,actual,forecast,prev,revised_prev,impact_type"
    )
    if header != expected_header:
        errs.append(f"csv_header_mismatch:{header!r}")

if errs:
    print("EXPORT_FAIL:", "; ".join(errs), file=sys.stderr)
    sys.exit(2)

results_dir = repo / "results" / "calendar"
broker_dir = results_dir / broker
manifest_dir = results_dir / "manifests"
broker_dir.mkdir(parents=True, exist_ok=True)
manifest_dir.mkdir(parents=True, exist_ok=True)
dest_csv = broker_dir / csv_path.name
dest_csv.write_bytes(csv_path.read_bytes())
manifest = dict(complete)
manifest.update({
    "shell_login": int(login) if str(login).isdigit() else login,
    "shell_server": server,
    "wineprefix": wineprefix,
    "mt5_dir": mt5_dir,
    "wine_exit_code": rc,
    "export_started_utc": started,
    "export_finished_utc": finished,
    "csv_path": str(csv_path),
    "csv_copy": str(dest_csv),
    "csv_sha256": sha,
})
manifest_path = manifest_dir / f"{broker}_{run_id}.json"
manifest_path.write_text(json.dumps(manifest, indent=2) + "\n")
print(json.dumps({
    "ok": True,
    "broker": broker,
    "rows": complete.get("rows"),
    "csv_copy": str(dest_csv),
    "manifest": str(manifest_path),
}, indent=2))
PY

info "Calendar export verified. Manifest under results/calendar/manifests/ (commit only manifests)."
