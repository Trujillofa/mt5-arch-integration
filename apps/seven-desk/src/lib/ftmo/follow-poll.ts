import type { BridgeOpenPosition, BridgePendingOrder } from "@/lib/bridge-orders";
import {
  diffFollowTickets,
  upsertSnapshotPendings,
  upsertSnapshotPositions,
  type FollowDiffResult,
  type FollowSession,
} from "@/lib/copy-engine";
import type { DeskState } from "@/lib/types";
import { validateFtmoFollowSnapshot } from "@/lib/ftmo/snapshot";
import { ACCOUNT_IDS } from "@/lib/seed";

export interface FtmoFollowPlan {
  positions: BridgeOpenPosition[];
  pendings: BridgePendingOrder[];
  diff: FollowDiffResult;
  /** Desk state after applying the snapshot; diff is against the prior state. */
  nextDesk: DeskState;
}

export type FtmoFollowPlanResult =
  | { ok: true; plan: FtmoFollowPlan }
  | { ok: false; reason: string };

/**
 * Plan one follow poll against the previous authoritative desk state, then
 * compute the post-ingestion desk state. The diff MUST be calculated before
 * ingestion so SL/TP changes are visible as modify actions.
 */
export function planFtmoFollowPoll(input: {
  report: unknown;
  armed: boolean;
  desk: DeskState;
  session: FollowSession;
  nowMs?: number;
}): FtmoFollowPlanResult {
  if (!input.armed) return { ok: false, reason: "disarmed" };
  const validated = validateFtmoFollowSnapshot(input.report, { nowMs: input.nowMs });
  if (!validated.ok) return { ok: false, reason: validated.reason };
  const { positions, pendings } = validated;
  const diff = diffFollowTickets(input.session, positions, pendings, input.desk.positions);
  const afterPendings = upsertSnapshotPendings(
    input.desk,
    ACCOUNT_IDS.ftmo,
    "ftmo",
    pendings
  );
  const nextDesk = upsertSnapshotPositions(
    afterPendings,
    ACCOUNT_IDS.ftmo,
    "ftmo",
    positions
  );
  return {
    ok: true,
    plan: { positions, pendings, diff, nextDesk },
  };
}

export interface FtmoFollowRuntimeDeps {
  fetchReport: () => Promise<unknown>;
  isArmed: () => boolean;
  /** Arm/disarm epoch captured at poll start; any change invalidates the poll. */
  getGeneration: () => number;
  getDesk: () => DeskState;
  getSession: () => FollowSession;
  applyPlan: (plan: FtmoFollowPlan) => void;
  executeActions: (plan: FtmoFollowPlan, isStillArmed: () => boolean) => Promise<void>;
  nowMs?: () => number;
}

export type FtmoFollowRunResult =
  | { status: "disarmed" }
  | { status: "suspended"; reason: string }
  | { status: "ok"; actions: number };

/** Single-flight runtime path shared by the component and lifecycle tests. */
export async function runFtmoFollowPoll(
  deps: FtmoFollowRuntimeDeps
): Promise<FtmoFollowRunResult> {
  if (!deps.isArmed()) return { status: "disarmed" };
  const generation = deps.getGeneration();
  const isCurrentSession = () => deps.isArmed() && deps.getGeneration() === generation;
  let report: unknown;
  try {
    report = await deps.fetchReport();
  } catch {
    return { status: "suspended", reason: "probe_failed" };
  }
  if (!isCurrentSession()) return { status: "disarmed" };
  const planned = planFtmoFollowPoll({
    report,
    armed: true,
    desk: deps.getDesk(),
    session: deps.getSession(),
    nowMs: deps.nowMs?.(),
  });
  if (!planned.ok) return { status: "suspended", reason: planned.reason };
  if (!isCurrentSession()) return { status: "disarmed" };
  deps.applyPlan(planned.plan);
  if (!isCurrentSession()) return { status: "disarmed" };
  await deps.executeActions(planned.plan, isCurrentSession);
  if (!isCurrentSession()) return { status: "disarmed" };
  return { status: "ok", actions: planned.plan.diff.actions.length };
}
