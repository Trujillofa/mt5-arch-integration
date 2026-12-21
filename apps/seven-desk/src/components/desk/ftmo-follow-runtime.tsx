"use client";

import { useCallback, useEffect, useRef } from "react";
import { useDesk } from "@/lib/desk-context";
import { LIVE_FOLLOW_POLL_MS, useLiveProbePoll } from "@/lib/use-live-probe-poll";

/**
 * Always mounted. Terminal follow must not die when the FTMO card unmounts.
 */
export function FtmoFollowRuntime() {
  const { state, followFtmoTerminal } = useDesk();
  const followArmed = state.ftmoFollowTerminal;
  const busyRef = useRef(false);

  const run = useCallback(async () => {
    if (!followArmed || busyRef.current) return;
    busyRef.current = true;
    try {
      await followFtmoTerminal();
    } finally {
      busyRef.current = false;
    }
  }, [followArmed, followFtmoTerminal]);

  useEffect(() => {
    if (followArmed) void run();
  }, [followArmed, run]);

  // run() guards itself with busyRef, so the poll hook does not need the ref during render.
  useLiveProbePoll(() => run(), false, followArmed ? LIVE_FOLLOW_POLL_MS : 0);

  return null;
}
