"""The EA must not misreport its own version.

A deployed build that claims the wrong version is how a stale EA hides: the
live FP Markets terminal served the deal dump while printing "v1.23", and the
Vantage terminal printed "v1.23" while running a build that had no deal dump at
all. Both were only caught by hand-grepping the deployed source. These tests
keep the three places the version appears from drifting apart again.
"""

from __future__ import annotations

import re
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
EA = ROOT / "mql5" / "Mt5ArchBridge.mq5"
SNAPSHOTS = ROOT / "mql5" / "Include" / "FileBridgeSnapshots.mqh"
RO_EA = ROOT / "mql5" / "Mt5ArchBridgeReadOnly.mq5"
INSTALL_BRIDGE = ROOT / "scripts" / "06-install-file-bridge.sh"
INSTALL_ALL = ROOT / "scripts" / "18-install-forex-indicator.sh"


@pytest.fixture(scope="module")
def source() -> str:
    return EA.read_text(encoding="utf-8")


def test_property_version_matches_bridge_version_define(source: str) -> None:
    prop = re.search(r'#property\s+version\s+"([\d.]+)"', source)
    define = re.search(r'#define\s+BRIDGE_VERSION\s+"([\d.]+)"', source)
    assert prop is not None, "no #property version"
    assert define is not None, "no BRIDGE_VERSION define"
    assert prop.group(1) == define.group(1), (
        "#property version and BRIDGE_VERSION disagree — the EA would misreport "
        "its version in the Journal and the heartbeat"
    )


def test_oninit_print_uses_the_define_not_a_literal(source: str) -> None:
    """A literal here is exactly the drift that shipped v1.23 twice."""
    assert 'WRITER v" + BRIDGE_VERSION' in source
    assert not re.search(r"WRITER v\d+\.\d+", source), "hardcoded version in OnInit print"


def test_heartbeat_writes_the_version_field() -> None:
    snapshots = SNAPSHOTS.read_text(encoding="utf-8")
    assert '" version=" + BRIDGE_VERSION' in snapshots
    assert '" readonly=" + (BRIDGE_READONLY ? "true" : "false")' in snapshots
    assert "OrderSend(" not in snapshots
    assert "#include <DeskOrderBridge" not in snapshots
    assert "void WriteOrders()" in snapshots
    assert "void WriteQuotes()" in snapshots
    write_all = snapshots.index("void WriteAll()")
    assert snapshots.index("WriteQuotes();", write_all) < snapshots.index(
        'Put(g_dir + "\\\\heartbeat.txt"', write_all
    )
    assert snapshots.index("WriteOrders();", write_all) < snapshots.index(
        'Put(g_dir + "\\\\heartbeat.txt"', write_all
    )


def test_readonly_ea_is_snapshot_only() -> None:
    text = RO_EA.read_text(encoding="utf-8")
    assert "#include <FileBridgeSnapshots.mqh>" in text
    assert "#include <DeskOrderBridge" not in text
    assert "OrderSend(" not in text
    assert "OrderSend" not in text
    assert "DeskOrderProcessIfRequested" not in text
    assert "desk_live_order_request" not in text
    assert "#define BRIDGE_READONLY true" in text
    assert 'WRITER v" + BRIDGE_VERSION' in text
    assert "readonly=true" in text
    prop = re.search(r'#property\s+version\s+"([\d.]+)"', text)
    define = re.search(r'#define\s+BRIDGE_VERSION\s+"([\d.]+)"', text)
    assert prop is not None and define is not None
    assert prop.group(1) == define.group(1)


def test_min_deal_dump_version_is_not_ahead_of_the_ea(source: str) -> None:
    """Python must not demand a version the shipped EA cannot report."""
    from mt5_arch.file_bridge import MIN_DEAL_DUMP_VERSION

    define = re.search(r'#define\s+BRIDGE_VERSION\s+"([\d.]+)"', source)
    assert define is not None
    ea_version = tuple(int(p) for p in define.group(1).split("."))
    assert ea_version >= MIN_DEAL_DUMP_VERSION


def test_bridge_installer_deploys_desk_control() -> None:
    text = INSTALL_BRIDGE.read_text(encoding="utf-8")
    assert "mql5/Include/DeskControl.mqh" in text
    assert "DeskOrderBridge.mqh missing DeskControl include" in text
    assert "DeskControl.mqh missing from Include/" in text


def test_bridge_installer_compiles_candidate_before_replacing() -> None:
    text = INSTALL_BRIDGE.read_text(encoding="utf-8")
    assert "Mt5ArchBridge.candidate.mq5" in text
    assert "Mt5ArchBridge.candidate.ex5" in text
    assert "timeout -k 10s 90s wine" in text
    assert "cannot compile; no source or includes were replaced" in text
    assert 'rm -f "$EX5"' not in text, "installer must not delete the live ex5 before compile"
    assert 'mv -f "$CAND_EX5" "$EX5"' in text
    assert "old ex5 preserved" in text
    assert text.index('if [[ -z "$METAEDITOR" ]]') < text.index(
        'cp -f "$REPO_ROOT/mql5/Include/FxSymbolRegistry.mqh"'
    )
    assert "timeout compile log" in text
    assert 'cp -f "$CAND_LOG" "$LOG"' in text
    assert "SRC_VERSION" in text
    assert "Heartbeat is ${age}s old" in text
    assert "Running bridge heartbeat" in text


def test_login_bridge_does_not_swallow_installer_failure() -> None:
    text = (ROOT / "scripts" / "13-force-login-bridge.sh").read_text(encoding="utf-8")
    assert '"$SCRIPT_DIR/06-install-file-bridge.sh" || warn' not in text


def test_bulk_installer_deploys_desk_control() -> None:
    text = INSTALL_ALL.read_text(encoding="utf-8")
    assert "mql5/Include/DeskControl.mqh" in text
