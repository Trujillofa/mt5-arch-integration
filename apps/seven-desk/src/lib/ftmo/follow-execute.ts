import { parseOpenPositions, parsePendingOrders } from "@/lib/bridge-orders";
import type {
  BridgeOpenPosition,
  BridgeOrderResult,
  BridgePendingOrder,
} from "@/lib/bridge-orders";
import { COPY_FANOUT_SKIP, liveCopySlTpError, liveUs30SlError } from "@/lib/copy-fanout";
import { liveCloseAlreadyFlat, type FollowSession } from "@/lib/copy-engine";
import {
  FORTRADERS_EXPECTED_LOGIN,
  FORTRADERS_EXPECTED_SERVER,
} from "@/lib/fortraders/types";
import {
  FUNDEDNEXT_EXPECTED_LOGIN,
  FUNDEDNEXT_EXPECTED_SERVER,
} from "@/lib/fundednext/types";
import {
  FUNDINGPIPS_EXPECTED_LOGIN,
  FUNDINGPIPS_EXPECTED_SERVER,
} from "@/lib/fundingpips/types";
import { followLevelValue, followObligationKey } from "@/lib/ftmo/follow-reconciliation";
import type { FollowObligation, FollowObligationBook } from "@/lib/ftmo/follow-reconciliation";
import type { FtmoFollowPlan } from "@/lib/ftmo/follow-poll";
import { uid } from "@/lib/ids";
import type { LiveBroker, LiveOrderResult, LiveOrderType } from "@/lib/live-order/types";
import {
  NEOMAA_EXPECTED_LOGIN,
  NEOMAA_EXPECTED_SERVER,
} from "@/lib/neomaa/types";
import type { BlotterEvent, DeskState, Position, Side } from "@/lib/types";
import { WSF_EXPECTED_LOGIN, WSF_SERVER_NEEDLE } from "@/lib/wsf/constants";

export interface DestinationBrokerSnapshot {
  positions: BridgeOpenPosition[];
  pendings: BridgePendingOrder[];
  orderResult: BridgeOrderResult | null;
  fetchedAt: string;
}

export type DestinationSnapshotValidation =
  | { ok: true; snapshot: DestinationBrokerSnapshot }
  | { ok: false; reason: string };

const DESTINATION_SNAPSHOT_MAX_AGE_MS = 30_000;
const DESTINATION_FUTURE_TOLERANCE_MS = 2_000;
const DESTINATION_ACK_FALLBACK_MS = 90_000;

interface DestinationIdentity {
  login: string;
  server: string | null;
  serverNeedle: string;
}

const DESTINATION_IDENTITY: Partial<Record<LiveBroker, DestinationIdentity>> = {
  wsf: { login: WSF_EXPECTED_LOGIN, server: null, serverNeedle: WSF_SERVER_NEEDLE },
  fundednext: {
    login: FUNDEDNEXT_EXPECTED_LOGIN,
    server: FUNDEDNEXT_EXPECTED_SERVER,
    serverNeedle: FUNDEDNEXT_EXPECTED_SERVER,
  },
  fundingpips: {
    login: FUNDINGPIPS_EXPECTED_LOGIN,
    server: FUNDINGPIPS_EXPECTED_SERVER,
    serverNeedle: FUNDINGPIPS_EXPECTED_SERVER,
  },
  neomaa: {
    login: NEOMAA_EXPECTED_LOGIN,
    server: NEOMAA_EXPECTED_SERVER,
    serverNeedle: NEOMAA_EXPECTED_SERVER,
  },
  fortraders: {
    login: FORTRADERS_EXPECTED_LOGIN,
    server: FORTRADERS_EXPECTED_SERVER,
    serverNeedle: FORTRADERS_EXPECTED_SERVER,
  },
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function finiteOrNull(value: unknown): boolean {
  return value == null || (typeof value === "number" && Number.isFinite(value));
}

function numberOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/** Millisecond epoch timestamps only; rejects NaN, zero, negatives, and seconds. */
function validEpochMs(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 1_000_000_000_000;
}

function validDestinationPosition(value: unknown): boolean {
  if (!isRecord(value)) return false;
  const ticket = value.ticket;
  if (typeof ticket !== "number" || !Number.isInteger(ticket) || ticket <= 0) return false;
  return finiteOrNull(value.sl ?? value.stop_loss) && finiteOrNull(value.tp ?? value.take_profit);
}

function validDestinationPending(value: unknown): boolean {
  if (!isRecord(value)) return false;
  const ticket = value.ticket;
  if (typeof ticket !== "number" || !Number.isInteger(ticket) || ticket <= 0) return false;
  return finiteOrNull(value.sl ?? value.stop_loss) && finiteOrNull(value.tp ?? value.take_profit);
}

function validDestinationTicketSet(rows: unknown[]): boolean {
  const tickets = new Set<number>();
  for (const row of rows) {
    if (!isRecord(row) || typeof row.ticket !== "number") return false;
    if (tickets.has(row.ticket)) return false;
    tickets.add(row.ticket);
  }
  return true;
}

function parseReportOrderResult(report: Record<string, unknown>): BridgeOrderResult | null {
  const raw = report.orderResult;
  if (!isRecord(raw)) return null;
  const requestId = typeof raw.requestId === "string" ? raw.requestId : "";
  const fetchedAt = typeof raw.fetchedAt === "string" ? raw.fetchedAt : "";
  if (!requestId || !fetchedAt) return null;
  return {
    requestId,
    ok: raw.ok === true,
    stage: typeof raw.stage === "string" ? raw.stage : "",
    reason: typeof raw.reason === "string" ? raw.reason : "",
    ticket: numberOrNull(raw.ticket),
    position: numberOrNull(raw.position),
    sl: numberOrNull(raw.sl),
    tp: numberOrNull(raw.tp),
    fetchedAt,
  };
}

/**
 * Strict destination probe validation. A disconnected, stale, wrong-account or
 * structurally incomplete snapshot can never confirm a destination action.
 */
export function validateDestinationBrokerSnapshot(
  broker: LiveBroker,
  report: unknown,
  options: { nowMs?: number; maxAgeMs?: number; notBeforeMs?: number } = {}
): DestinationSnapshotValidation {
  if (broker === "ftmo" || broker === "alphacapital") {
    return { ok: false, reason: "unsupported_broker" };
  }
  const identity = DESTINATION_IDENTITY[broker];
  if (!identity) return { ok: false, reason: "unknown_broker" };
  if (!isRecord(report)) return { ok: false, reason: "report_not_object" };
  if (report.snapshotComplete !== true) return { ok: false, reason: "snapshot_incomplete" };
  if (report.connectionStatus !== "connected") return { ok: false, reason: "not_connected" };
  const login = report.login == null ? "" : String(report.login);
  if (login !== identity.login) return { ok: false, reason: "wrong_login" };
  const server = typeof report.server === "string" ? report.server : "";
  const serverOk = identity.server
    ? server === identity.server
    : server.toLowerCase().includes(identity.serverNeedle.toLowerCase());
  if (!serverOk) return { ok: false, reason: "wrong_server" };
  if (typeof report.fetchedAt !== "string") return { ok: false, reason: "missing_fetched_at" };
  const fetchedMs = Date.parse(report.fetchedAt);
  if (!Number.isFinite(fetchedMs)) return { ok: false, reason: "invalid_fetched_at" };
  const nowMs = options.nowMs ?? Date.now();
  const maxAgeMs = options.maxAgeMs ?? DESTINATION_SNAPSHOT_MAX_AGE_MS;
  if (!validEpochMs(nowMs)) return { ok: false, reason: "invalid_now" };
  if (!Number.isFinite(maxAgeMs) || maxAgeMs <= 0) {
    return { ok: false, reason: "invalid_max_age" };
  }
  if (nowMs - fetchedMs > maxAgeMs) {
    return { ok: false, reason: "stale_snapshot" };
  }
  if (fetchedMs - nowMs > DESTINATION_FUTURE_TOLERANCE_MS) {
    return { ok: false, reason: "future_snapshot" };
  }
  if (options.notBeforeMs != null) {
    if (!validEpochMs(options.notBeforeMs) || options.notBeforeMs > nowMs) {
      return { ok: false, reason: "invalid_dispatched_at" };
    }
    if (fetchedMs <= options.notBeforeMs) {
      return { ok: false, reason: "pre_dispatch_snapshot" };
    }
  }
  if (!Array.isArray(report.openPositions)) {
    return { ok: false, reason: "missing_open_positions" };
  }
  if (!Array.isArray(report.pendingOrders)) {
    return { ok: false, reason: "missing_pending_orders" };
  }
  if (
    !validDestinationTicketSet(report.openPositions) ||
    !report.openPositions.every(validDestinationPosition)
  ) {
    return { ok: false, reason: "invalid_open_positions" };
  }
  if (
    !validDestinationTicketSet(report.pendingOrders) ||
    !report.pendingOrders.every(validDestinationPending)
  ) {
    return { ok: false, reason: "invalid_pending_orders" };
  }
  const positions = parseOpenPositions({ positions: report.openPositions });
  const pendings = parsePendingOrders({ orders: report.pendingOrders });
  if (positions.length !== report.openPositions.length) {
    return { ok: false, reason: "invalid_open_positions" };
  }
  if (pendings.length !== report.pendingOrders.length) {
    return { ok: false, reason: "invalid_pending_orders" };
  }
  return {
    ok: true,
    snapshot: {
      positions,
      pendings,
      orderResult: parseReportOrderResult(report),
      fetchedAt: report.fetchedAt,
    },
  };
}

export interface FollowOrderRequest {
  symbol: string;
  side: string;
  volume?: number;
  sl?: number | null;
  tp?: number | null;
  ticket?: number | null;
  orderType?: LiveOrderType;
}

export interface FollowMasterPlaceInput {
  ticket: number;
  symbol: string;
  side: Side;
  lots: number;
  sl: number | null;
  tp: number | null;
  orderType: LiveOrderType;
  livePending: boolean;
  groupId: string;
  price?: number | null;
  skipSlaves?: boolean;
}

export interface FollowFillApplyInput {
  pendingTicket: number;
  positionTicket: number;
  groupId: string;
  position?: BridgeOpenPosition;
}

export interface FollowBlotterInput {
  accountId: string;
  role: BlotterEvent["role"];
  symbol: string;
  side: Side;
  lots: number;
  price: number;
  orderType?: LiveOrderType;
  status: BlotterEvent["status"];
  reason: string;
  liveTicket?: number;
  latencyMs?: number;
  httpAction: "send" | "cancel" | "close" | "modify";
  groupId?: string;
}

/**
 * Everything the follow executor touches. Production wires these to desk-store
 * and postLiveOrder; lifecycle tests wire them to an in-memory desk + fake HTTP
 * so the exact runtime execution path is exercised offline.
 */
export interface FollowExecutionPort {
  getDesk: () => DeskState;
  postOrder: (
    broker: LiveBroker,
    action: "open" | "close" | "cancel" | "modify",
    input: FollowOrderRequest
  ) => Promise<LiveOrderResult>;
  /** Destination broker probe report; validated before any reconciliation. */
  probeBroker?: (broker: LiveBroker) => Promise<unknown>;
  placeFollowMaster: (input: FollowMasterPlaceInput) => void;
  applyFollowTicketFill: (input: FollowFillApplyInput) => void;
  applyFollowLevels: (groupId: string, sl: number | null, tp: number | null) => void;
  applyPositionModify: (positionId: string, sl: number | null, tp: number | null) => void;
  applyLiveCopyResult: (eventId: string, result: LiveOrderResult, broker: LiveBroker) => void;
  dropLiveDeskRow: (positionId: string, reason: string, httpAction?: "close" | "cancel") => void;
  flattenPosition: (positionId: string) => string | null;
  markLiveCloseFailed: (positionId: string, reason: string) => void;
  recordLiveHttpBlotter: (input: FollowBlotterInput) => void;
  patchDesk: (updater: (current: DeskState) => DeskState) => void;
  resolveGroup: (groupId: string) => void;
  markFollowSlaveCatchup: (groupId: string) => void;
  takeFollowSlaveCatchup: () => string[];
  fanOutLiveSlaves: (groupId: string, shouldContinue?: () => boolean) => Promise<void>;
  setActionError: (message: string | null) => void;
  pendingReasonFor: (broker: LiveBroker) => string;
  now?: () => number;
}

export type FollowDispatchOutcome = "confirmed" | "timeout" | "rejected";

export function classifyFollowDispatch(
  result: Pick<LiveOrderResult, "ok" | "stage" | "reason">
): FollowDispatchOutcome {
  if (result.ok) return "confirmed";
  if (result.stage === "timeout" || /timeout|timed out|deadline/i.test(result.reason ?? "")) {
    return "timeout";
  }
  return "rejected";
}

export type FollowReconcileOutcome =
  | { status: "confirmed"; confirmedSl: number | null; confirmedTp: number | null }
  | { status: "still_needed"; confirmedSl: number | null; confirmedTp: number | null }
  | { status: "filled"; confirmedSl: number | null; confirmedTp: number | null }
  | { status: "position_gone" }
  | { status: "unavailable" };

/**
 * Reconcile a timed-out destination request against the destination broker's
 * actual state before any retry is dispatched.
 */
export async function reconcileFollowObligation(
  obligation: FollowObligation,
  probeBroker?: (broker: LiveBroker) => Promise<unknown>,
  options: { nowMs?: number; maxAgeMs?: number } = {}
): Promise<FollowReconcileOutcome> {
  if (!probeBroker) return { status: "unavailable" };
  if (obligation.ticket == null) return { status: "unavailable" };
  if (!validEpochMs(obligation.dispatchedAt)) return { status: "unavailable" };
  let raw: unknown;
  try {
    raw = await probeBroker(obligation.broker);
  } catch {
    return { status: "unavailable" };
  }
  const validated = validateDestinationBrokerSnapshot(obligation.broker, raw, {
    nowMs: options.nowMs,
    maxAgeMs: options.maxAgeMs,
    notBeforeMs: obligation.dispatchedAt,
  });
  if (!validated.ok) return { status: "unavailable" };
  const snapshot = validated.snapshot;
  const nowMs = options.nowMs ?? Date.now();
  const snapshotMs = Date.parse(snapshot.fetchedAt);
  if (!validEpochMs(snapshotMs)) return { status: "unavailable" };
  const ack = snapshot.orderResult;
  if (obligation.requestId) {
    if (ack && ack.requestId === obligation.requestId) {
      const ackMs = Date.parse(ack.fetchedAt);
      if (
        !validEpochMs(ackMs) ||
        ackMs <= obligation.dispatchedAt ||
        ackMs - nowMs > DESTINATION_FUTURE_TOLERANCE_MS
      ) {
        return { status: "unavailable" };
      }
      if (snapshotMs <= ackMs) return { status: "unavailable" };
    } else if (nowMs - obligation.dispatchedAt < DESTINATION_ACK_FALLBACK_MS) {
      // One result slot per broker: a newer request can replace our ACK.
      // Wait for the bounded fallback rather than confirming from stale evidence.
      return { status: "unavailable" };
    }
  }
  if (obligation.kind === "modify") {
    const live = snapshot.positions.find((row) => row.ticket === obligation.ticket);
    if (!live) return { status: "position_gone" };
    const sl = followLevelValue(live.sl);
    const tp = followLevelValue(live.tp);
    if (sl === obligation.desiredSl && tp === obligation.desiredTp) {
      return { status: "confirmed", confirmedSl: sl, confirmedTp: tp };
    }
    return { status: "still_needed", confirmedSl: sl, confirmedTp: tp };
  }
  if (obligation.kind === "cancel") {
    const live = snapshot.positions.find((row) => row.ticket === obligation.ticket);
    if (live) {
      return {
        status: "filled",
        confirmedSl: followLevelValue(live.sl),
        confirmedTp: followLevelValue(live.tp),
      };
    }
    const stillThere = snapshot.pendings.some((row) => row.ticket === obligation.ticket);
    if (stillThere) return { status: "still_needed", confirmedSl: null, confirmedTp: null };
    if (ack && ack.requestId === obligation.requestId && ack.ok === false) {
      return { status: "still_needed", confirmedSl: null, confirmedTp: null };
    }
    return { status: "confirmed", confirmedSl: null, confirmedTp: null };
  }
  const stillThere = snapshot.positions.some((row) => row.ticket === obligation.ticket);
  if (!stillThere) return { status: "confirmed", confirmedSl: null, confirmedTp: null };
  const live = snapshot.positions.find((row) => row.ticket === obligation.ticket);
  return {
    status: "still_needed",
    confirmedSl: followLevelValue(live?.sl),
    confirmedTp: followLevelValue(live?.tp),
  };
}

/** Browser-side destination probe used by production timeout reconciliation. */
export async function probeDestinationBroker(broker: LiveBroker): Promise<unknown> {
  if (broker === "ftmo" || broker === "alphacapital") return null;
  try {
    const response = await fetch(`/api/${broker}/probe?poll=1`, { cache: "no-store" });
    if (!response.ok) return null;
    return await response.json();
  } catch {
    return null;
  }
}

function targetSlaveLegs(deskPositions: Position[], groupId: string): Position[] {
  return deskPositions.filter(
    (row) =>
      row.groupId === groupId &&
      row.liveBroker != null &&
      row.liveBroker !== "ftmo" &&
      !COPY_FANOUT_SKIP.has(row.liveBroker)
  );
}

async function modifyFollowGroup(
  groupId: string,
  masterTicket: number,
  sl: number | null,
  tp: number | null,
  isStillArmed: () => boolean,
  port: FollowExecutionPort,
  book: FollowObligationBook
): Promise<void> {
  const latestSl = followLevelValue(sl);
  const latestTp = followLevelValue(tp);
  const legs = targetSlaveLegs(port.getDesk().positions, groupId).filter(
    (row) => !row.livePending && row.liveBroker
  );
  for (const row of legs) {
    if (!row.liveBroker) continue;
    const key = followObligationKey("modify", row.id);
    let confirmedSl = followLevelValue(row.sl);
    let confirmedTp = followLevelValue(row.tp);
    const existing = book.get(key);

    if (existing?.status === "timeout") {
      const reconciled = await reconcileFollowObligation(existing, port.probeBroker, {
        nowMs: port.now?.(),
      });
      if (reconciled.status === "unavailable") {
        book.upsert({
          ...existing,
          desiredSl: latestSl,
          desiredTp: latestTp,
          confirmedSl,
          confirmedTp,
          updatedAt: port.now?.() ?? Date.now(),
          reason: `${existing.broker} modify timed out — destination confirmation pending`,
        });
        port.setActionError(
          `follow · FTMO ticket ${masterTicket} · ${row.liveBroker} modify timed out — reconcile before retry`
        );
        continue;
      }
      if (reconciled.status === "position_gone") {
        book.resolve(key);
        continue;
      }
      // The probe observed the destination's actual protection. Display that
      // observed state, then compare it with the latest master target.
      confirmedSl = reconciled.confirmedSl;
      confirmedTp = reconciled.confirmedTp;
      if (
        confirmedSl !== followLevelValue(row.sl) ||
        confirmedTp !== followLevelValue(row.tp)
      ) {
        port.applyPositionModify(row.id, confirmedSl, confirmedTp);
      }
      if (confirmedSl === latestSl && confirmedTp === latestTp) {
        book.resolve(key);
        continue;
      }
      // The previous request may be confirmed, but the master target moved.
      // Keep the obligation outstanding for the latest target.
      if (!isStillArmed()) {
        book.upsert({
          ...existing,
          desiredSl: latestSl,
          desiredTp: latestTp,
          confirmedSl,
          confirmedTp,
          status: "queued",
          reason: "destination confirmed the previous target; latest protection outstanding",
          updatedAt: port.now?.() ?? Date.now(),
        });
        return;
      }
    } else if (confirmedSl === latestSl && confirmedTp === latestTp) {
      book.resolve(key);
      continue;
    }

    if (!isStillArmed()) return;
    const now = port.now?.() ?? Date.now();
    const base = {
      key,
      kind: "modify" as const,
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
      desiredSl: latestSl,
      desiredTp: latestTp,
      confirmedSl,
      confirmedTp,
      attempts: (existing?.attempts ?? 0) + 1,
      updatedAt: now,
      generation: null as number | null,
      dispatchedAt: now,
      requestId: null as string | null,
    };
    book.upsert({ ...base, status: "queued", reason: "awaiting destination confirmation" });
    const symbol =
      row.liveBroker === "wsf" && row.symbol === "EURUSD" ? "EURUSDc" : row.symbol;
    const payload = await port.postOrder(row.liveBroker, "modify", {
      symbol,
      side: row.side,
      sl,
      tp,
      ticket: row.liveOrder ?? null,
      orderType: "market",
    });
    const ms = payload.holdMs;
    const ticket = payload.ticket ?? payload.position ?? row.liveOrder;
    if (payload.ok) {
      book.resolve(key);
      port.applyPositionModify(row.id, sl, tp);
    } else {
      const outcome = classifyFollowDispatch(payload);
      const status = outcome === "timeout" ? "timeout" : "rejected";
      const reason = payload.reason || `${row.liveBroker} modify failed`;
      book.upsert({
        ...base,
        status,
        reason,
        updatedAt: port.now?.() ?? Date.now(),
        requestId: payload.requestId || null,
      });
      port.setActionError(
        `follow · FTMO ticket ${masterTicket} · ${row.liveBroker} modify ${status}: ${reason}`
      );
    }
    port.recordLiveHttpBlotter({
      accountId: row.accountId,
      role: "slave",
      symbol,
      side: row.side,
      lots: row.lots,
      price: row.entry,
      orderType: row.orderType,
      status: payload.ok ? "filled" : "error",
      reason: payload.ok
        ? `follow · FTMO ticket ${masterTicket} · HTTP modify · ticket ${ticket ?? "—"} · ${ms ?? "—"}ms`
        : `follow · FTMO ticket ${masterTicket} · ${payload.reason || `${row.liveBroker} modify failed`}`,
      liveTicket: ticket ?? undefined,
      latencyMs: ms,
      httpAction: "modify",
      groupId,
    });
  }
}

async function closeFollowGroup(
  groupId: string,
  masterTicket: number | null,
  isStillArmed: () => boolean,
  port: FollowExecutionPort,
  book: FollowObligationBook,
  failures: string[]
): Promise<void> {
  const targets = port
    .getDesk()
    .positions.filter((row) => row.liveBroker != null && row.groupId === groupId);
  for (const row of targets) {
    if (!row.liveBroker) continue;
    let kind: "close" | "cancel" = row.livePending ? "cancel" : "close";
    const label = `follow · FTMO ticket ${masterTicket ?? row.liveOrder ?? "—"}`;
    if (COPY_FANOUT_SKIP.has(row.liveBroker) || row.liveBroker === "ftmo") {
      book.resolveRow(row.id);
      port.dropLiveDeskRow(row.id, `${label} · ${kind} local`, kind);
      continue;
    }
    let key = followObligationKey(kind, row.id);
    const existing = book.get(key);
    if (existing?.status === "timeout") {
      const reconciled = await reconcileFollowObligation(existing, port.probeBroker, {
        nowMs: port.now?.(),
      });
      if (reconciled.status === "unavailable") {
        book.upsert({
          ...existing,
          updatedAt: port.now?.() ?? Date.now(),
          reason: `${existing.broker} ${kind} timed out — destination confirmation pending`,
        });
        port.setActionError(
          `follow · FTMO ticket ${masterTicket ?? row.liveOrder ?? "—"} · ${existing.broker} ${kind} confirmation pending`
        );
        if (!isStillArmed()) return;
        continue;
      }
      if (!isStillArmed()) return;
      if (reconciled.status === "confirmed") {
        book.resolve(key);
        port.flattenPosition(row.id);
        continue;
      }
      if (reconciled.status === "position_gone") {
        book.resolve(key);
        continue;
      }
      if (reconciled.status === "filled") {
        // The pending order filled instead of cancelling. Convert the cancel
        // obligation into a close obligation and dispatch the close now.
        book.resolve(key);
        kind = "close";
        key = followObligationKey(kind, row.id);
      }
      // still_needed: the position/pending still exists at the destination → retry.
    }
    const now = port.now?.() ?? Date.now();
    const base = {
      key,
      kind: kind as "close" | "cancel",
      groupId,
      masterTicket,
      positionId: row.id,
      accountId: row.accountId,
      broker: row.liveBroker,
      ticket: row.liveOrder ?? null,
      symbol: row.symbol,
      side: row.side,
      lots: row.lots,
      livePending: kind === "cancel" && Boolean(row.livePending),
      desiredSl: null as number | null,
      desiredTp: null as number | null,
      confirmedSl: followLevelValue(row.sl),
      confirmedTp: followLevelValue(row.tp),
      attempts: (existing?.attempts ?? 0) + 1,
      updatedAt: now,
      generation: null as number | null,
      dispatchedAt: now,
      requestId: null as string | null,
    };
    // Record before checking the session: if disarm interrupts the loop, the
    // remaining destination stays recoverable for the next armed poll.
    book.upsert({ ...base, status: "queued", reason: "awaiting destination confirmation" });
    if (!isStillArmed()) return;
    const symbol =
      row.liveBroker === "wsf" && row.symbol === "EURUSD" ? "EURUSDc" : row.symbol;
    const payload = await port.postOrder(row.liveBroker, kind, {
      symbol,
      side: row.side,
      ticket: row.liveOrder ?? null,
      orderType:
        row.orderType ??
        (row.livePending ? (row.side === "sell" ? "sell_limit" : "buy_limit") : "market"),
    });
    const ms = payload.holdMs;
    const ticket = payload.order ?? payload.ticket ?? row.liveOrder;
    const alreadyFlat = liveCloseAlreadyFlat(payload);
    if (alreadyFlat) {
      book.resolve(key);
      port.flattenPosition(row.id);
    } else {
      const outcome = classifyFollowDispatch(payload);
      const status = outcome === "timeout" ? "timeout" : "rejected";
      const reason = payload.reason || `${row.liveBroker} live ${kind} failed`;
      book.upsert({
        ...base,
        status,
        reason,
        updatedAt: port.now?.() ?? Date.now(),
        requestId: payload.requestId || null,
      });
      port.markLiveCloseFailed(row.id, `${reason} — desk row kept`);
      failures.push(`${row.liveBroker}: ${reason}`);
    }
    port.recordLiveHttpBlotter({
      accountId: row.accountId,
      role: "slave",
      symbol,
      side: row.side,
      lots: row.lots,
      price: row.entry,
      orderType: row.orderType,
      status: alreadyFlat ? "filled" : "error",
      reason: alreadyFlat
        ? `${label} · HTTP ${kind} · ${ms ?? "—"}ms`
        : payload.reason || `${row.liveBroker} live ${kind} failed`,
      liveTicket: ticket ?? undefined,
      latencyMs: ms,
      httpAction: kind,
      groupId,
    });
  }
}

/**
 * Execute one follow plan with per-destination reconciliation. Every dispatch
 * rechecks `isStillArmed()` (which includes the follow epoch) immediately
 * before posting so disarm/rearm can never continue an old generation.
 */
export async function executeFtmoFollowPlan(
  plan: FtmoFollowPlan,
  isStillArmed: () => boolean,
  port: FollowExecutionPort
): Promise<void> {
  const book = plan.diff.next.obligations;
  const positions = plan.positions;
  const pendings = plan.pendings;
  const diff = plan.diff;
  const catchup = port.takeFollowSlaveCatchup();
  const snapshot = port.getDesk();
  const sltpErr = liveCopySlTpError(snapshot);

  for (const action of diff.actions) {
    if (!isStillArmed()) return;
    if (action.kind === "open") {
      const groupId =
        diff.next.pendingToGroup.get(action.ticket) ?? diff.next.followGroups.get(action.ticket);
      if (!groupId) continue;
      const src =
        action.source === "pending"
          ? pendings.find((row) => row.ticket === action.ticket)
          : positions.find((row) => row.ticket === action.ticket);
      const us30Err = liveUs30SlError(action.symbol, action.sl, true);
      port.placeFollowMaster({
        ticket: action.ticket,
        symbol: action.symbol,
        side: action.side,
        lots: action.lots,
        sl: action.sl,
        tp: action.tp,
        orderType: action.orderType,
        livePending: action.livePending,
        groupId,
        price: src?.price ?? null,
        skipSlaves: Boolean(sltpErr) || Boolean(us30Err),
      });
      if (sltpErr) {
        const ftmo = port.getDesk().accounts.find((row) => row.firmId === "ftmo");
        port.recordLiveHttpBlotter({
          accountId: ftmo?.id ?? snapshot.masterId,
          role: "master",
          symbol: action.symbol,
          side: action.side,
          lots: action.lots,
          price: src?.price ?? 0,
          orderType: action.orderType,
          status: "error",
          reason: `follow · FTMO ticket ${action.ticket} · ${sltpErr}`,
          liveTicket: action.ticket,
          httpAction: "send",
          groupId,
        });
        continue;
      }
      if (us30Err) continue;
      port.resolveGroup(groupId);
      if (!isStillArmed()) return;
      await port.fanOutLiveSlaves(groupId, isStillArmed);
      continue;
    }
    if (action.kind === "fill") {
      port.applyFollowTicketFill({
        pendingTicket: action.pendingTicket,
        positionTicket: action.positionTicket,
        groupId: action.groupId,
        position: positions.find((row) => row.ticket === action.positionTicket),
      });
      port.markFollowSlaveCatchup(action.groupId);
      continue;
    }
    if (action.kind === "close" || action.kind === "cancel") {
      const failures: string[] = [];
      await closeFollowGroup(action.groupId, action.ticket, isStillArmed, port, book, failures);
      if (failures.length && isStillArmed()) port.setActionError(failures.join(" · "));
      continue;
    }
    if (action.kind === "modify") {
      port.applyFollowLevels(action.groupId, action.sl, action.tp);
      await modifyFollowGroup(
        action.groupId,
        action.ticket,
        action.sl,
        action.tp,
        isStillArmed,
        port,
        book
      );
    }
  }

  for (const groupId of catchup) {
    if (!isStillArmed()) return;
    const pendingSlaves = targetSlaveLegs(port.getDesk().positions, groupId).filter(
      (row) => row.livePending
    );
    for (const row of pendingSlaves) {
      if (!isStillArmed()) return;
      if (!row.liveBroker) continue;
      const broker = row.liveBroker;
      const symbol = broker === "wsf" && row.symbol === "EURUSD" ? "EURUSDc" : row.symbol;
      const dispatchStartedAt = port.now?.() ?? Date.now();
      const cancelled = await port.postOrder(broker, "cancel", {
        symbol,
        side: row.side,
        ticket: row.liveOrder ?? null,
        orderType: row.orderType ?? (row.side === "sell" ? "sell_limit" : "buy_limit"),
      });
      port.recordLiveHttpBlotter({
        accountId: row.accountId,
        role: "slave",
        symbol,
        side: row.side,
        lots: row.lots,
        price: row.entry,
        orderType: row.orderType,
        status: liveCloseAlreadyFlat(cancelled) ? "filled" : "error",
        reason: liveCloseAlreadyFlat(cancelled)
          ? `follow · FTMO ticket ${row.liveOrder ?? "—"} · HTTP cancel · ${cancelled.holdMs ?? "—"}ms`
          : cancelled.reason || `${broker} cancel failed`,
        liveTicket: row.liveOrder,
        latencyMs: cancelled.holdMs,
        httpAction: "cancel",
        groupId,
      });
      if (!liveCloseAlreadyFlat(cancelled)) {
        const key = followObligationKey("cancel", row.id);
        const now = port.now?.() ?? Date.now();
        const outcome = classifyFollowDispatch(cancelled);
        const status = outcome === "timeout" ? "timeout" : "rejected";
        const reason = cancelled.reason || `${broker} cancel failed`;
        port.markLiveCloseFailed(row.id, `${reason} — desk row kept`);
        book.upsert({
          key,
          kind: "cancel",
          groupId,
          masterTicket: row.liveOrder ?? null,
          positionId: row.id,
          accountId: row.accountId,
          broker,
          ticket: row.liveOrder ?? null,
          symbol,
          side: row.side,
          lots: row.lots,
          livePending: true,
          desiredSl: null,
          desiredTp: null,
          confirmedSl: followLevelValue(row.sl),
          confirmedTp: followLevelValue(row.tp),
          status,
          reason,
          attempts: (book.get(key)?.attempts ?? 0) + 1,
          updatedAt: now,
          generation: null,
          dispatchedAt: dispatchStartedAt,
          requestId: cancelled.requestId || null,
        });
        continue;
      }
      port.flattenPosition(row.id);
      if (!isStillArmed()) return;
      const eventId = uid("blt");
      port.patchDesk((current) => ({
        ...current,
        blotter: [
          {
            id: eventId,
            groupId,
            accountId: row.accountId,
            role: "slave" as const,
            symbol,
            side: row.side,
            lots: row.lots,
            requestedPrice: row.entry,
            orderType: "market" as const,
            sl: row.sl,
            tp: row.tp,
            status: "queued" as const,
            reason: port.pendingReasonFor(broker),
            createdAt: Date.now(),
            updatedAt: Date.now(),
          },
          ...current.blotter,
        ].slice(0, 200),
      }));
      if (!isStillArmed()) return;
      const opened = await port.postOrder(broker, "open", {
        symbol,
        side: row.side,
        volume: row.lots,
        sl: row.sl,
        tp: row.tp,
        orderType: "market",
      });
      port.applyLiveCopyResult(eventId, opened, broker);
    }
  }
}

export function unresolvedFollowObligations(book: FollowObligationBook): FollowObligation[] {
  return book.all();
}

/** Re-exported for tests that assert request inputs without reaching into stores. */
export type { FollowSession, FollowExecutionPort as FollowPort };
