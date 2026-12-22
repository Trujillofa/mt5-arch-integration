#!/usr/bin/env bash
# Disable MT5 terminal event sounds (connect/alert/EA/news) across Wine prefixes.
# MT5 reads Config/common.ini at startup; restart a running terminal to apply.
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
exec python3 "$SCRIPT_DIR/disable_terminal_sounds.py" "$@"
