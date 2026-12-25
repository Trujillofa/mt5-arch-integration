#!/usr/bin/env bash
# Install all custom MQL5 indicators + EA + includes into Wine MT5 prefixes.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# shellcheck source=/dev/null
source "${ROOT}/scripts/lib.sh" 2>/dev/null || true

if [[ -f "${ROOT}/config/local.paths" ]]; then
  # shellcheck disable=SC1091
  source "${ROOT}/config/local.paths"
fi

WINEPREFIX="${WINEPREFIX:-${HOME}/.mt5}"
export WINEPREFIX

CANDIDATES=(
  "${WINEPREFIX}/drive_c/Program Files/MetaTrader 5/MQL5"
  "${WINEPREFIX}/drive_c/Program Files/WSFmarkets MT5 Terminal/MQL5"
  "${WINEPREFIX}/drive_c/Program Files/FP Markets MT5 Terminal/MQL5"
  "${WINEPREFIX}/drive_c/Program Files/Vantage International MT5/MQL5"
  "${WINEPREFIX}/drive_c/Program Files/MetaTrader 5 EXNESS/MQL5"
  "${HOME}/.mt5/drive_c/Program Files/MetaTrader 5/MQL5"
  "${HOME}/.mt5-wsf/drive_c/Program Files/WSFmarkets MT5 Terminal/MQL5"
  "${HOME}/.mt5-fpmarkets/drive_c/Program Files/FP Markets MT5 Terminal/MQL5"
  "${HOME}/.mt5-vantage/drive_c/Program Files/Vantage International MT5/MQL5"
  "${HOME}/.mt5-exness/drive_c/Program Files/MetaTrader 5 EXNESS/MQL5"
  "${HOME}/.mt5-ftmo/drive_c/Program Files/FTMO Global Markets MT5 Terminal/MQL5"
  "${HOME}/.mt5-fundednext/drive_c/Program Files/FundedNext MT5 Terminal/MQL5"
  "${HOME}/.mt5-alphacapital/drive_c/Program Files/ACG Markets MT5 Terminal/MQL5"
  "${HOME}/.mt5-fundingpips/drive_c/Program Files/FundingPips 2 MT5 Terminal/MQL5"
  "${HOME}/.mt5-neomaa/drive_c/Program Files/Neomaaa MT5 Terminal/MQL5"
  "${HOME}/.mt5-fortraders/drive_c/Program Files/FT Trading MT5 Terminal/MQL5"
)

SRC_INC=(
  "${ROOT}/mql5/Include/ForexUtils.mqh"
  "${ROOT}/mql5/Include/FxSymbolRegistry.mqh"
  "${ROOT}/mql5/Include/DeskControl.mqh"
  "${ROOT}/mql5/Include/DeskOrderBridge.mqh"
  "${ROOT}/mql5/Include/FileBridgeSnapshots.mqh"
  "${ROOT}/mql5/Include/IndexSessionUtils.mqh"
  "${ROOT}/mql5/Include/IndexM5Export.mqh"
  "${ROOT}/mql5/Include/BtcSessionUtils.mqh"
  "${ROOT}/mql5/Include/SignalContract.mqh"
  "${ROOT}/mql5/Include/ChartObjects.mqh"
  "${ROOT}/mql5/Include/SessionVwapOr.mqh"
)
SRC_IND=(
  "${ROOT}/mql5/Indicators/ForexIndicatorTemplate.mq5"
  "${ROOT}/mql5/Indicators/ForexHtfPivotsFib.mq5"
  "${ROOT}/mql5/Indicators/BtcTrendPullback.mq5"
  "${ROOT}/mql5/Indicators/UsIndexSessionScalp.mq5"
  "${ROOT}/mql5/Indicators/BtcNySessionScalp.mq5"
)
SRC_EA=(
  "${ROOT}/mql5/Experts/ForexSignalLogger.mq5"
  "${ROOT}/mql5/Experts/ForexHtfFibTester.mq5"
  "${ROOT}/mql5/Experts/TradeTransactionJournal.mq5"
  "${ROOT}/mql5/Mt5ArchBridge.mq5"
  "${ROOT}/mql5/Mt5ArchBridgeReadOnly.mq5"
)
# Third-party experts kept verbatim for the Strategy Tester — see
# mql5/Experts/vendor/PROVENANCE.md. Copied so MetaEditor can compile them;
# attaching either to a chart is a manual act and carries virtual-stop risk.
SRC_EA_VENDOR=(
  "${ROOT}/mql5/Experts/vendor/GDS_Renko_ADX_Demo.mq5"
  "${ROOT}/mql5/Experts/vendor/GDS_Renko_Bollinger_4Mode_Demo.mq5"
)
SRC_SCRIPTS=(
  "${ROOT}/mql5/Scripts/ExportHtfFibParityFixture.mq5"
  "${ROOT}/mql5/Scripts/ExportSymbolCapabilities.mq5"
  "${ROOT}/mql5/Scripts/ExportSymbolSyncAudit.mq5"
  "${ROOT}/mql5/Scripts/ExportXauHistory.mq5"
  "${ROOT}/mql5/Scripts/ExportInstrumentHistory.mq5"
  "${ROOT}/mql5/Scripts/ExportEconomicCalendar.mq5"
  "${ROOT}/mql5/Scripts/ExportUsIndexM5.mq5"
  "${ROOT}/mql5/Scripts/ExportTickSpreads.mq5"
)
# Runtime data (no recompile needed — regenerate with scripts/tpl_to_sr_levels.py)
SRC_FILES=(
  "${ROOT}/mql5/Files/forex_sr_levels.csv"
)
SRC_PRESETS=(
  "${ROOT}/mql5/Presets/ForexSignalLogger-UsIndexSessionScalp.set"
  "${ROOT}/mql5/Presets/ForexSignalLogger-BtcNySessionScalp.set"
)

for inc in "${SRC_INC[@]}"; do
  if [[ ! -f "${inc}" ]]; then
    echo "ERROR: missing ${inc}" >&2
    exit 1
  fi
done

for f in "${SRC_FILES[@]}"; do
  if [[ ! -f "${f}" ]]; then
    echo "ERROR: missing ${f} (regenerate: python3 scripts/tpl_to_sr_levels.py)" >&2
    exit 1
  fi
done

installed=0
declare -A SEEN=()
for mql5 in "${CANDIDATES[@]}"; do
  [[ -d "${mql5}" ]] || continue
  real="$(readlink -f "${mql5}" 2>/dev/null || echo "${mql5}")"
  [[ -n "${SEEN[$real]+x}" ]] && continue
  SEEN[$real]=1

  mkdir -p "${mql5}/Indicators" "${mql5}/Include" "${mql5}/Experts" "${mql5}/Scripts" "${mql5}/Files" "${mql5}/Presets"
  for inc in "${SRC_INC[@]}"; do
    cp -v "${inc}" "${mql5}/Include/$(basename "${inc}")"
  done
  if [[ -f "${ROOT}/config/symbols/registry.json" ]]; then
    cp -v "${ROOT}/config/symbols/registry.json" "${mql5}/Files/symbol_registry.json"
  fi
  for f in "${SRC_FILES[@]}"; do
    [[ -f "${f}" ]] && cp -v "${f}" "${mql5}/Files/"
  done
  for f in "${SRC_IND[@]}"; do
    [[ -f "${f}" ]] && cp -v "${f}" "${mql5}/Indicators/"
  done
  for f in "${SRC_EA[@]}"; do
    if [[ -f "${f}" ]]; then
      base="$(basename "${f}")"
      # Bridge lives as EA in Experts (and historically Advisors) — keep Experts
      cp -v "${f}" "${mql5}/Experts/${base}"
    fi
  done
  mkdir -p "${mql5}/Experts/vendor"
  for f in "${SRC_EA_VENDOR[@]}"; do
    [[ -f "${f}" ]] && cp -v "${f}" "${mql5}/Experts/vendor/$(basename "${f}")"
  done
  for f in "${SRC_PRESETS[@]}"; do
    [[ -f "${f}" ]] && cp -v "${f}" "${mql5}/Presets/"
  done
  for f in "${SRC_SCRIPTS[@]}"; do
    [[ -f "${f}" ]] && cp -v "${f}" "${mql5}/Scripts/"
  done
  echo "Installed → ${mql5}"
  installed=$((installed + 1))
done

if [[ "${installed}" -eq 0 ]]; then
  echo "ERROR: no MT5 MQL5 directory found." >&2
  exit 1
fi

# Also stage runtime data in Common\Files: the Strategy Tester agent sandbox does not
# see the terminal's MQL5\Files, and the indicator falls back to FILE_COMMON.
for prefix in "${WINEPREFIX}" "${HOME}"/.mt5 "${HOME}"/.mt5-*; do
  common="${prefix}/drive_c/users/${USER}/AppData/Roaming/MetaQuotes/Terminal/Common/Files"
  [[ -d "${common}" ]] || continue
  for f in "${SRC_FILES[@]}"; do
    [[ -f "${f}" ]] && cp -v "${f}" "${common}/"
  done
done

cat <<'EOF'

Next steps:
  1. MetaEditor (F4) → compile (F7):
       Include/ForexUtils.mqh          (auto via includes)
       Include/FxSymbolRegistry.mqh    (auto via includes)
       Include/IndexSessionUtils.mqh   (auto via includes)
       Include/BtcSessionUtils.mqh     (auto via includes)
       Include/SignalContract.mqh      (auto via includes)
       Include/ChartObjects.mqh        (auto via includes)
       Include/SessionVwapOr.mqh       (auto via includes)
       Indicators/ForexHtfPivotsFib.mq5     ← FX/gold primary
       Indicators/BtcTrendPullback.mq5     ← BTCUSD primary
       Indicators/UsIndexSessionScalp.mq5  ← US30/US100 M5 scalp
       Indicators/BtcNySessionScalp.mq5    ← BTCUSD M5 NY-desk (SCREEN_FAIL observe)
       Indicators/ForexIndicatorTemplate.mq5
       Experts/ForexSignalLogger.mq5        ← optional log-only EA
       Experts/TradeTransactionJournal.mq5  ← optional read-only trade-id journal
       Scripts/ExportHtfFibParityFixture.mq5 ← optional MQL5↔Python dump
       Scripts/ExportSymbolCapabilities.mq5  ← optional broker-symbol dump
       Scripts/ExportSymbolSyncAudit.mq5     ← optional H1 calendar / spread audit
       Scripts/ExportEconomicCalendar.mq5    ← optional MetaQuotes calendar dump
       Scripts/ExportUsIndexM5.mq5           ← US100/US30 M5 dump (does not kill terminal)
       Scripts/ExportTickSpreads.mq5         ← optional per-broker tick spread dump
  2. FX/gold H1: ForexHtfPivotsFib
     BTCUSD H1:  BtcTrendPullback
     US30/US100 M5: UsIndexSessionScalp
     BTCUSD M5 NY-desk: BtcNySessionScalp (observe-only, SCREEN_FAIL)
  3. Optional: Experts → ForexSignalLogger (Algo Trading green)
       FX:  InpIndicatorName=ForexHtfPivotsFib  buffer 8
       Template: buffer 9
       BTC: InpIndicatorName=BtcTrendPullback   buffer 7  MaxSpreadPips=0
       US index: InpIndicatorName=UsIndexSessionScalp buffer 8  MaxSpreadPips=0
       BTC NY M5: InpIndicatorName=BtcNySessionScalp buffer 8  MaxSpreadPips=0
       presets: Presets/ForexSignalLogger-UsIndexSessionScalp.set
                Presets/ForexSignalLogger-BtcNySessionScalp.set
       — logs signals only, never orders
  4. CSV logs: MQL5/Files/forex_signals/
     Trade-id journal (optional): Experts → TradeTransactionJournal
       InpBroker required; writes MQL5/Files/mt5_arch/journal/<session_id>/ (ids only, never orders)
  5. S/R levels: MQL5/Files/forex_sr_levels.csv (yellow=HIGH white=MED blue=LOW)
       re-export .tpl zones -> python3 scripts/tpl_to_sr_levels.py -> rerun this
       script -> refresh the chart. No recompile needed.
  6. When attaching Mt5ArchBridge, set InpBroker=vantage|fpmarkets|exness|wsf.
     A failed OnInit (empty/wrong InpBroker) surfaces to Python as a stale heartbeat.
EOF
