import type { BridgeOpenPosition, BridgePendingOrder } from "@/lib/bridge-orders";
import { validateFtmoFollowSnapshot } from "@/lib/ftmo/snapshot";

export type FtmoProbeIngestPlan =
  | { ok: true; positions: BridgeOpenPosition[]; pendings: BridgePendingOrder[] }
  | { ok: false; reason: string };

/**
 * The card probe is display-only while terminal follow is armed. The follow
 * runtime is the single authoritative snapshot writer during that epoch.
 */
export function planFtmoProbeIngest(input: {
  report: unknown;
  followArmed: boolean;
  nowMs?: number;
}): FtmoProbeIngestPlan {
  if (input.followArmed) return { ok: false, reason: "follow_armed" };
  const validated = validateFtmoFollowSnapshot(input.report, { nowMs: input.nowMs });
  if (!validated.ok) return { ok: false, reason: validated.reason };
  return { ok: true, positions: validated.positions, pendings: validated.pendings };
}
