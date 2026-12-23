import type { LiveBroker } from "@/lib/live-order/types";
import type { Position, Side } from "@/lib/types";

export type FollowObligationKind = "modify" | "close" | "cancel";

/**
 * `queued` marks a recorded action that has not been submitted yet (for
 * example a disarm interrupted a multi-destination loop). Rejected/timeout
 * obligations stay stored until a later poll confirms them.
 */
export type FollowObligationStatus = "queued" | "rejected" | "timeout";

export interface FollowObligation {
  key: string;
  kind: FollowObligationKind;
  groupId: string;
  /** FTMO master ticket that originated the obligation. */
  masterTicket: number | null;
  /** Destination desk row this obligation belongs to. */
  positionId: string;
  accountId: string;
  broker: LiveBroker;
  /** Destination broker ticket at dispatch time. */
  ticket: number | null;
  symbol: string;
  side: Side;
  lots: number;
  livePending: boolean;
  /** Desired protection for modify; null for close/cancel. */
  desiredSl: number | null;
  desiredTp: number | null;
  /** Last confirmed destination protection (slave desk row, never master). */
  confirmedSl: number | null;
  confirmedTp: number | null;
  status: FollowObligationStatus;
  reason: string;
  attempts: number;
  updatedAt: number;
  generation: number | null;
  /** Epoch ms when the destination request was submitted. */
  dispatchedAt: number | null;
  /** Live-order request id when the API returned one. */
  requestId: string | null;
}

export function followObligationKey(kind: FollowObligationKind, positionId: string): string {
  return `${kind}:${positionId}`;
}

export function followLevelValue(value: number | null | undefined): number | null {
  return value == null || !Number.isFinite(value) || value === 0 ? null : value;
}

/**
 * Session-only per-destination obligations. Records survive disarm/rearm and
 * malformed snapshots; a record is removed only after confirmed execution.
 */
export class FollowObligationBook {
  private records = new Map<string, FollowObligation>();

  upsert(obligation: FollowObligation): FollowObligation {
    this.records.set(obligation.key, obligation);
    return obligation;
  }

  get(key: string): FollowObligation | undefined {
    return this.records.get(key);
  }

  getForRow(positionId: string, kind?: FollowObligationKind): FollowObligation | undefined {
    if (kind) return this.records.get(followObligationKey(kind, positionId));
    for (const row of this.records.values()) {
      if (row.positionId === positionId) return row;
    }
    return undefined;
  }

  resolve(key: string): void {
    this.records.delete(key);
  }

  resolveRow(positionId: string, kind?: FollowObligationKind): void {
    for (const [key, row] of this.records) {
      if (row.positionId !== positionId) continue;
      if (kind && row.kind !== kind) continue;
      this.records.delete(key);
    }
  }

  all(): FollowObligation[] {
    return [...this.records.values()].sort((a, b) => a.key.localeCompare(b.key));
  }

  forGroup(groupId: string): FollowObligation[] {
    return this.all().filter((row) => row.groupId === groupId);
  }

  clear(): void {
    this.records.clear();
  }

  /** Drop records whose destination row no longer exists on the desk. */
  pruneMissingRows(deskPositions: Position[]): void {
    const ids = new Set(deskPositions.map((row) => row.id));
    for (const [key, row] of this.records) {
      if (!ids.has(row.positionId)) this.records.delete(key);
    }
  }
}

const SKIP_BROKERS: ReadonlySet<string> = new Set(["alphacapital"]);

/**
 * Re-arm reconstruction: keep already recorded rejected/timeout obligations and
 * stage modify obligations whose slave row still lags the persisted master row.
 */
export function reconstructFollowObligations(
  deskPositions: Position[],
  followGroups: Map<number, string>,
  book: FollowObligationBook,
  now = Date.now()
): void {
  book.pruneMissingRows(deskPositions);
  const groups = new Map<string, number>();
  for (const [ticket, groupId] of followGroups) {
    if (!groups.has(groupId)) groups.set(groupId, ticket);
  }
  for (const [groupId, masterTicket] of groups) {
    const master = deskPositions.find(
      (row) => row.liveBroker === "ftmo" && row.groupId === groupId
    );
    if (!master) continue;
    const desiredSl = followLevelValue(master.sl);
    const desiredTp = followLevelValue(master.tp);
    for (const row of deskPositions) {
      if (row.groupId !== groupId) continue;
      if (!row.liveBroker || row.liveBroker === "ftmo") continue;
      if (SKIP_BROKERS.has(row.liveBroker)) continue;
      if (row.livePending) continue;
      const confirmedSl = followLevelValue(row.sl);
      const confirmedTp = followLevelValue(row.tp);
      if (confirmedSl === desiredSl && confirmedTp === desiredTp) {
        book.resolve(followObligationKey("modify", row.id));
        continue;
      }
      const key = followObligationKey("modify", row.id);
      if (book.get(key)) continue;
      book.upsert({
        key,
        kind: "modify",
        groupId,
        masterTicket,
        positionId: row.id,
        accountId: row.accountId,
        broker: row.liveBroker,
        ticket: row.liveOrder ?? null,
        symbol: row.symbol,
        side: row.side,
        lots: row.lots,
        livePending: false,
        desiredSl,
        desiredTp,
        confirmedSl,
        confirmedTp,
        status: "queued",
        reason: "staged after arm — awaiting destination reconciliation",
        attempts: 0,
        updatedAt: now,
        generation: null,
        dispatchedAt: null,
        requestId: null,
      });
    }
  }
}
