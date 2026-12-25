#!/usr/bin/env bash
# Install and compile Mt5ArchBridge.mq5 into the Wine MT5 Experts folder.
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib.sh
source "$SCRIPT_DIR/lib.sh"

load_dotenv
export_wine_env
require_cmd wine
require_cmd timeout

SRC="$REPO_ROOT/mql5/Mt5ArchBridge.mq5"
TERM="$(find_terminal64 || true)"
if [[ -n "$TERM" ]]; then
  TERM_DIR="$(cd "$(dirname "$TERM")" && pwd)"
else
  TERM_DIR="$WINEPREFIX/drive_c/Program Files/MetaTrader 5"
fi
EXPERTS="$TERM_DIR/MQL5/Experts"
# Case can vary by installer (MetaEditor64.exe vs metaeditor64.exe)
METAEDITOR=""
for cand in \
  "$TERM_DIR/MetaEditor64.exe" \
  "$TERM_DIR/metaeditor64.exe"
do
  if [[ -f "$cand" ]]; then METAEDITOR="$cand"; break; fi
done
if [[ -z "$METAEDITOR" ]]; then
  die "MetaEditor64.exe missing — cannot compile; no source or includes were replaced"
fi

[[ -f "$SRC" ]] || die "missing $SRC"
# Create Experts dir if prefix exists but tree incomplete
if [[ ! -d "$EXPERTS" ]]; then
  if [[ -d "$TERM_DIR" ]]; then
    mkdir -p "$EXPERTS"
  else
    die "Experts dir missing — install MT5 first (./scripts/mt5linux-arch.sh or 02-install-mt5.sh)"
  fi
fi

INCLUDE_DIR="$TERM_DIR/MQL5/Include"
mkdir -p "$EXPERTS" "$INCLUDE_DIR"
cp -f "$REPO_ROOT/mql5/Include/FxSymbolRegistry.mqh" \
  "$INCLUDE_DIR/FxSymbolRegistry.mqh"
cp -f "$REPO_ROOT/mql5/Include/FileBridgeSnapshots.mqh" \
  "$INCLUDE_DIR/FileBridgeSnapshots.mqh"
cp -f "$REPO_ROOT/mql5/Include/DeskOrderBridge.mqh" \
  "$INCLUDE_DIR/DeskOrderBridge.mqh"
cp -f "$REPO_ROOT/mql5/Include/DeskControl.mqh" \
  "$INCLUDE_DIR/DeskControl.mqh"
info "Copied bridge includes to $INCLUDE_DIR"
# Verify deploy (gating for install path)
if ! grep -q 'EventSetTimer' "$SRC"; then
  die "source EA missing EventSetTimer (second-based refresh)"
fi
if ! grep -q 'OnTick' "$SRC"; then
  die "source EA missing OnTick backup path"
fi
if ! grep -q 'FileBridgeSnapshots.mqh' "$SRC"; then
  die "source EA missing FileBridgeSnapshots.mqh include"
fi
if ! grep -q 'FxResolveSymbol' "$INCLUDE_DIR/FileBridgeSnapshots.mqh"; then
  die "FileBridgeSnapshots.mqh missing FxResolveSymbol (explicit registry)"
fi
if ! grep -q 'IsEffectivelyConnected' "$INCLUDE_DIR/FileBridgeSnapshots.mqh"; then
  die "FileBridgeSnapshots.mqh missing IsEffectivelyConnected (Wine TERMINAL_CONNECTED fallback)"
fi
if ! grep -q 'terminal_connected' "$INCLUDE_DIR/FileBridgeSnapshots.mqh"; then
  die "FileBridgeSnapshots.mqh missing terminal_connected account field"
fi
if ! grep -q 'DeskOrderProcessIfRequested' "$SRC"; then
  die "source EA missing DeskOrderProcessIfRequested (in-process desk limits)"
fi
if ! grep -q 'TRADE_ACTION_SLTP' "$INCLUDE_DIR/DeskOrderBridge.mqh"; then
  die "DeskOrderBridge.mqh missing TRADE_ACTION_SLTP (position modify)"
fi
if ! grep -q '#include <DeskControl.mqh>' "$INCLUDE_DIR/DeskOrderBridge.mqh"; then
  die "DeskOrderBridge.mqh missing DeskControl include"
fi
if [[ ! -f "$INCLUDE_DIR/DeskControl.mqh" ]]; then
  die "DeskControl.mqh missing from Include/"
fi
if ! grep -q 'WriteOrders' "$INCLUDE_DIR/FileBridgeSnapshots.mqh"; then
  die "FileBridgeSnapshots.mqh missing WriteOrders (OrdersTotal dump)"
fi
if ! grep -q 'orders.json' "$INCLUDE_DIR/FileBridgeSnapshots.mqh"; then
  die "FileBridgeSnapshots.mqh missing orders.json"
fi
if [[ ! -f "$INCLUDE_DIR/DeskOrderBridge.mqh" ]]; then
  die "DeskOrderBridge.mqh missing from Include/"
fi
if [[ ! -f "$INCLUDE_DIR/FileBridgeSnapshots.mqh" ]]; then
  die "FileBridgeSnapshots.mqh missing from Include/"
fi
info "Deployed EA has timer + OnTick + connection fields"

EX5="$EXPERTS/Mt5ArchBridge.ex5"
LOG="$EXPERTS/Mt5ArchBridge.log"
CAND_MQ5="$EXPERTS/Mt5ArchBridge.candidate.mq5"
CAND_EX5="$EXPERTS/Mt5ArchBridge.candidate.ex5"
CAND_LOG="$EXPERTS/Mt5ArchBridge.candidate.log"
cleanup_candidate() {
  rm -f "$CAND_MQ5" "$CAND_EX5" "$CAND_LOG"
}
trap cleanup_candidate EXIT

info "Compiling candidate with MetaEditor (old ex5 stays in place until success)..."
cp -f "$SRC" "$CAND_MQ5"
set +e
(
  cd "$EXPERTS"
  timeout -k 10s 90s wine "$METAEDITOR" /compile:"Mt5ArchBridge.candidate.mq5" /log 2>/dev/null
)
compile_status=$?
set -e
if [[ "$compile_status" -eq 124 || "$compile_status" -eq 137 ]]; then
  if [[ -f "$CAND_LOG" ]]; then
    cp -f "$CAND_LOG" "$LOG"
    info "timeout compile log:"; iconv -f UTF-16 -t UTF-8 "$LOG" 2>/dev/null | tail -30 || tr -d '\000' <"$LOG" | tail -30
  fi
  die "MetaEditor timed out after 90s (killed after 10s) — old ex5 preserved"
fi
if [[ -f "$CAND_LOG" ]]; then
  cp -f "$CAND_LOG" "$LOG"
fi
if [[ ! -f "$CAND_EX5" ]]; then
  [[ -f "$LOG" ]] && { info "compile log:"; iconv -f UTF-16 -t UTF-8 "$LOG" 2>/dev/null | tail -30 || tr -d '\000' <"$LOG" | tail -30; }
  die "candidate compile failed — old ex5 preserved; rerun this installer after fixing the compile"
fi
if [[ "$CAND_EX5" -ot "$CAND_MQ5" ]]; then
  die "candidate ex5 is older than candidate mq5 — old ex5 preserved"
fi
cp -f "$SRC" "$EXPERTS/Mt5ArchBridge.mq5"
mv -f "$CAND_EX5" "$EX5"
info "Deployed source + binary: $EXPERTS/Mt5ArchBridge.mq5, $EX5 ($(stat -c%s "$EX5") bytes)"

HB="$TERM_DIR/MQL5/Files/mt5_arch/heartbeat.txt"
SRC_VERSION="$(sed -n 's/^#define BRIDGE_VERSION "\([0-9.]*\)"/\1/p' "$SRC" | head -1)"
if [[ -f "$HB" ]]; then
  age=$(( $(date +%s) - $(stat -c %Y "$HB") ))
  running_version="$(tr -d '\000' <"$HB" | grep -o 'version=[0-9.]*' | tail -1 || true)"
  if [[ "$age" -le 60 ]]; then
    info "Running bridge heartbeat: ${running_version:-version=unknown} (${age}s old)"
    if [[ "$running_version" != "version=${SRC_VERSION}" ]]; then
      warn "Terminal is still running ${running_version:-an older build}; restart it to load v${SRC_VERSION}"
    fi
  else
    warn "Heartbeat is ${age}s old — not reporting it as the running EA; restart the terminal to load v${SRC_VERSION}"
  fi
fi
# Ensure output dir exists for EA
mkdir -p "$TERM_DIR/MQL5/Files/mt5_arch"/{orders_in,orders_out}

cat <<'EOF'

Next (in the MetaTrader 5 GUI):

  1. Click **Algo Trading** on the toolbar until it is GREEN
  2. Tools → Options → Expert Advisors:
       ☑ Allow algorithmic trading
       ☑ Allow DLL imports  (optional)
  3. Navigator → Expert Advisors → Mt5ArchBridge
     Drag onto any chart (e.g. EURUSD H1)
     Set InpBroker=vantage|fpmarkets|exness|wsf (required).
     Empty/wrong InpBroker fails OnInit; Python then sees a stale heartbeat.
  4. Allow live trading in the EA dialog → OK
  5. Window → Tile Windows  (fixes large black empty chart area)

Then on Linux:

  export MT5_BACKEND=file
  uv run mt5-arch ping
  uv run mt5-arch account

EOF
