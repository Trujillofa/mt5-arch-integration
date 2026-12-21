"use client";

import { useCallback, useEffect, useRef } from "react";
import { useDesk } from "@/lib/desk-context";
import { LIVE_FOLLOW_POLL_MS, useLiveProbePoll } from "@/lib/use-live-probe-poll";
import type { FtmoLiveReport } from "@/lib/ftmo/types";
import { ACCOUNT_IDS } from "@/lib/seed";

/**
 * Always mounted. Terminal follow must not die when the FTMO card unmounts.
 */
export function FtmoFollowRuntime() {
  const {
    state,
    ingestBridgePendings,
    ingestBridgePositions,
    rememberFtmoBridge,
    followFtmoTerminal,
  } = useDesk();
  const followArmed = state.ftmoFollowTerminal;
  const busyRef = useRef(false);

  const run = useCallback(async () => {
    if (!followArmed || busyRef.current) return;
    busyRef.current = true;
    try {
      const response = await fetch("/api/ftmo/probe?poll=1", { cache: "no-store" });
      if (!response.ok) return;
      const next = (await response.json()) as FtmoLiveReport;
      const positions = next.openPositions ?? [];
      const pendings = next.pendingOrders ?? [];
      rememberFtmoBridge(positions, pendings);
      ingestBridgePendings(ACCOUNT_IDS.ftmo, "ftmo", pendings);
      ingestBridgePositions(ACCOUNT_IDS.ftmo, "ftmo", positions);
      if (next.connectionStatus !== "connected") return;
      await followFtmoTerminal(positions, pendings);
    } finally {
      busyRef.current = false;
    }
  }, [
    followArmed,
    rememberFtmoBridge,
    ingestBridgePendings,
    ingestBridgePositions,
    followFtmoTerminal,
  ]);

  useEffect(() => {
    if (followArmed) void run();
  }, [followArmed, run]);

  // run() guards itself with busyRef, so the poll hook does not need the ref during render.
  useLiveProbePoll(() => run(), false, followArmed ? LIVE_FOLLOW_POLL_MS : 0);

  return null;
}
