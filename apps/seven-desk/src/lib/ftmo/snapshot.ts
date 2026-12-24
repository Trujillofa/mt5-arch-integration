import type { BridgeOpenPosition, BridgePendingOrder } from "@/lib/bridge-orders";
import {
  FTMO_EXPECTED_LOGIN,
  FTMO_SERVER_NEEDLE,
} from "@/lib/ftmo/types";

export const DEFAULT_FTMO_SNAPSHOT_MAX_AGE_MS = 30_000;

export type FtmoSnapshotValidation =
  | { ok: true; positions: BridgeOpenPosition[]; pendings: BridgePendingOrder[] }
  | { ok: false; reason: string };

function finiteOrNull(value: unknown): boolean {
  return value == null || (typeof value === "number" && Number.isFinite(value));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function validPosition(value: unknown): value is BridgeOpenPosition {
  if (!isRecord(value)) return false;
  const ticket = value.ticket;
  if (typeof ticket !== "number" || !Number.isInteger(ticket) || ticket <= 0) return false;
  if (typeof value.symbol !== "string" || !value.symbol.trim()) return false;
  if (value.side !== "buy" && value.side !== "sell") return false;
  if (typeof value.volume !== "number" || !Number.isFinite(value.volume) || value.volume <= 0) {
    return false;
  }
  if (!finiteOrNull(value.price) || !finiteOrNull(value.sl) || !finiteOrNull(value.tp)) {
    return false;
  }
  if (value.profit != null && (typeof value.profit !== "number" || !Number.isFinite(value.profit))) {
    return false;
  }
  if (value.magic != null && (typeof value.magic !== "number" || !Number.isFinite(value.magic))) {
    return false;
  }
  return typeof value.status === "string" && value.status.trim().length > 0;
}

function validPending(value: unknown): value is BridgePendingOrder {
  if (!isRecord(value)) return false;
  const ticket = value.ticket;
  if (typeof ticket !== "number" || !Number.isInteger(ticket) || ticket <= 0) return false;
  if (typeof value.symbol !== "string" || !value.symbol.trim()) return false;
  if (value.side !== "buy" && value.side !== "sell") return false;
  if (typeof value.type !== "string" || !value.type.trim()) return false;
  if (typeof value.volume !== "number" || !Number.isFinite(value.volume) || value.volume <= 0) {
    return false;
  }
  if (!finiteOrNull(value.price) || !finiteOrNull(value.sl) || !finiteOrNull(value.tp)) {
    return false;
  }
  return typeof value.status === "string" && value.status.trim().length > 0;
}

function validateTicketSet(rows: unknown[]): boolean {
  const tickets = new Set<number>();
  for (const row of rows) {
    if (!isRecord(row) || typeof row.ticket !== "number") return false;
    if (tickets.has(row.ticket)) return false;
    tickets.add(row.ticket);
  }
  return true;
}

/**
 * Validate a complete, fresh, connected FTMO probe report before any ingestion
 * or follow reconciliation. Missing/incomplete arrays must suspend automatic
 * actions rather than being interpreted as a flat master book.
 */
export function validateFtmoFollowSnapshot(
  report: unknown,
  options: { nowMs?: number; maxAgeMs?: number } = {}
): FtmoSnapshotValidation {
  if (!isRecord(report)) return { ok: false, reason: "report_not_object" };
  if (report.connectionStatus !== "connected") return { ok: false, reason: "not_connected" };
  if (report.snapshotComplete !== true) return { ok: false, reason: "snapshot_incomplete" };
  if (report.login !== FTMO_EXPECTED_LOGIN) return { ok: false, reason: "wrong_login" };
  if (
    typeof report.server !== "string" ||
    !report.server.toLowerCase().includes(FTMO_SERVER_NEEDLE.toLowerCase())
  ) {
    return { ok: false, reason: "wrong_server" };
  }
  if (typeof report.fetchedAt !== "string") return { ok: false, reason: "missing_fetched_at" };
  const fetchedMs = Date.parse(report.fetchedAt);
  if (!Number.isFinite(fetchedMs)) return { ok: false, reason: "invalid_fetched_at" };
  const nowMs = options.nowMs ?? Date.now();
  const maxAgeMs = options.maxAgeMs ?? DEFAULT_FTMO_SNAPSHOT_MAX_AGE_MS;
  if (nowMs - fetchedMs > maxAgeMs || fetchedMs - nowMs > maxAgeMs) {
    return { ok: false, reason: "stale_snapshot" };
  }
  if (!Array.isArray(report.openPositions)) return { ok: false, reason: "missing_open_positions" };
  if (!Array.isArray(report.pendingOrders)) return { ok: false, reason: "missing_pending_orders" };
  if (!validateTicketSet(report.openPositions)) return { ok: false, reason: "duplicate_or_invalid_position_ticket" };
  if (!validateTicketSet(report.pendingOrders)) return { ok: false, reason: "duplicate_or_invalid_pending_ticket" };
  if (!report.openPositions.every(validPosition)) return { ok: false, reason: "invalid_open_positions" };
  if (!report.pendingOrders.every(validPending)) return { ok: false, reason: "invalid_pending_orders" };
  return {
    ok: true,
    positions: report.openPositions,
    pendings: report.pendingOrders,
  };
}
