#!/usr/bin/env bash
# Shared safe lifecycle for Wine MT5 data-exporter wrappers.
# Source after lib.sh (uses die/info/require_cmd). Default policy refuses to
# interrupt an existing terminal64.exe in the selected prefix.

exporter_acquire_lock() {
  local prefix="$1"
  require_cmd flock
  local lock_file="$prefix/.mt5_exporter.lock"
  mkdir -p "$prefix"
  exec 9>"$lock_file"
  flock -n 9 || die "another exporter holds lock $lock_file"
  EXPORTER_LOCK_FILE="$lock_file"
}

exporter_prepare_prefix() {
  local prefix="$1"
  local guard="$REPO_ROOT/scripts/exporter_guard.py"
  local args=(check "$prefix")
  if [[ "${EXPORTER_ALLOW_STOP_TERMINAL:-0}" == "1" ]]; then
    info "EXPORTER_ALLOW_STOP_TERMINAL=1 explicit override: stopping terminal64 in $prefix"
    args+=(--allow-stop)
  fi
  python3 "$guard" "${args[@]}" || die "refusing to interrupt a running terminal64 in $prefix; close it or set EXPORTER_ALLOW_STOP_TERMINAL=1 for a maintenance window"
}

exporter_snapshot_pids() {
  local prefix="$1"
  python3 "$REPO_ROOT/scripts/exporter_guard.py" pids "$prefix" | cut -d: -f1 | paste -sd, -
}

exporter_run_start_ticks() {
  python3 - <<'PY'
import os
print(int(float(open("/proc/uptime", encoding="utf-8").read().split()[0]) * os.sysconf("SC_CLK_TCK")))
PY
}

exporter_cleanup_own_terminals() {
  local prefix="$1"
  local exclude="${2:-}"
  local marker="${3:-}"
  local min_starttime="${4:-}"
  local args=(cleanup "$prefix" --exclude "$exclude")
  if [[ -n "$marker" ]]; then
    args+=(--marker "$marker")
  fi
  if [[ -n "$min_starttime" ]]; then
    args+=(--min-starttime "$min_starttime")
  fi
  python3 "$REPO_ROOT/scripts/exporter_guard.py" "${args[@]}" || die "failed to clean up exporter terminal64 in $prefix"
}
