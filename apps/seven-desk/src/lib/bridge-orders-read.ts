import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import {
  parseOpenPositions,
  parsePendingOrders,
  type BridgeOpenPosition,
  type BridgeOrderResult,
  type BridgePendingOrder,
} from "@/lib/bridge-orders";
import { canReportConnected, type BridgeFreshness } from "@/lib/bridge-freshness";

function isFile(path: string): boolean {
  try {
    return existsSync(path) && statSync(path).isFile();
  } catch {
    return false;
  }
}

export interface BridgeSnapshotRead {
  positions: BridgeOpenPosition[];
  pendings: BridgePendingOrder[];
  complete: boolean;
  issues: string[];
  /** Oldest component file mtime, or null when the pair is incomplete. */
  fetchedAt: string | null;
}

const ORDER_RESULT_FILES = ["desk_live_order_result.json", "wsf_desk_order_result.json"];

function asNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/** Newest live-order result file from the bridge dirs, for request acknowledgement. */
export function readBridgeOrderResult(dirs: string[]): BridgeOrderResult | null {
  let best: { result: BridgeOrderResult; mtime: number } | null = null;
  for (const dir of dirs) {
    for (const name of ORDER_RESULT_FILES) {
      const path = join(dir, name);
      const mtime = fileMtimeMs(path);
      if (mtime == null || (best && mtime <= best.mtime)) continue;
      try {
        const raw = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
        const requestId = typeof raw.request_id === "string" ? raw.request_id : "";
        if (!requestId) continue;
        best = {
          mtime,
          result: {
            requestId,
            ok: raw.ok === true,
            stage: typeof raw.stage === "string" ? raw.stage : "",
            reason: typeof raw.reason === "string" ? raw.reason : "",
            ticket: asNumber(raw.ticket ?? raw.order),
            position: asNumber(raw.position ?? raw.ticket ?? raw.order),
            sl: asNumber(raw.sl),
            tp: asNumber(raw.tp),
            fetchedAt: new Date(mtime).toISOString(),
          },
        };
      } catch {
        continue;
      }
    }
  }
  return best?.result ?? null;
}

function fileMtimeMs(path: string): number | null {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return null;
  }
}

function readArrayFile(path: string, key: "positions" | "orders"): unknown[] | null {
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as unknown;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    const list = (raw as Record<string, unknown>)[key];
    return Array.isArray(list) ? list : null;
  } catch {
    return null;
  }
}

function validRawPosition(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const row = value as Record<string, unknown>;
  const ticket = asNumber(row.ticket);
  return (
    ticket != null &&
    Number.isInteger(ticket) &&
    ticket > 0 &&
    typeof row.symbol === "string" &&
    row.symbol.trim().length > 0 &&
    (row.side === "buy" || row.side === "sell") &&
    asNumber(row.volume) != null &&
    asNumber(row.open_price ?? row.price) != null &&
    asNumber(row.stop_loss ?? row.sl) != null &&
    asNumber(row.take_profit ?? row.tp) != null
  );
}

function validRawPending(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const row = value as Record<string, unknown>;
  const ticket = asNumber(row.ticket);
  return (
    ticket != null &&
    Number.isInteger(ticket) &&
    ticket > 0 &&
    typeof row.symbol === "string" &&
    row.symbol.trim().length > 0 &&
    typeof row.type === "string" &&
    row.type.trim().length > 0 &&
    (row.side === "buy" || row.side === "sell") &&
    asNumber(row.volume) != null &&
    asNumber(row.price_open ?? row.price) != null &&
    asNumber(row.stop_loss ?? row.sl) != null &&
    asNumber(row.take_profit ?? row.tp) != null
  );
}

/**
 * Read a complete positions + orders snapshot from one bridge dir. Missing,
 * malformed, or stale files are reported as incomplete rather than empty.
 */
export function readBridgeSnapshotFromDirs(
  dirs: string[],
  freshness?: BridgeFreshness
): BridgeSnapshotRead {
  const issues: string[] = [];
  if (freshness && !canReportConnected(freshness)) {
    return {
      positions: [],
      pendings: [],
      complete: false,
      issues: ["bridge_not_connected"],
      fetchedAt: null,
    };
  }
  for (const dir of dirs) {
    const positionsPath = join(dir, "positions.json");
    const ordersPath = join(dir, "orders.json");
    const positionsMtime = fileMtimeMs(positionsPath);
    const ordersMtime = fileMtimeMs(ordersPath);
    const positionsList =
      positionsMtime == null ? null : readArrayFile(positionsPath, "positions");
    const ordersList = ordersMtime == null ? null : readArrayFile(ordersPath, "orders");
    if (positionsList === null) issues.push("positions_unreadable");
    if (ordersList === null) issues.push("orders_unreadable");
    if (positionsList !== null && ordersList !== null) {
      const oldestMs = Math.min(positionsMtime!, ordersMtime!);
      if (!positionsList.every(validRawPosition) || !ordersList.every(validRawPending)) {
        issues.push("malformed_snapshot_rows");
        continue;
      }
      const positions = parseOpenPositions({ positions: positionsList });
      const pendings = parsePendingOrders({ orders: ordersList });
      if (
        positions.length !== positionsList.length ||
        pendings.length !== ordersList.length
      ) {
        issues.push("malformed_snapshot_rows");
        continue;
      }
      return {
        positions,
        pendings,
        complete: true,
        issues: [],
        fetchedAt: new Date(oldestMs).toISOString(),
      };
    }
    // If a dir has both files but one is malformed, keep looking only if a
    // later candidate can provide a complete pair; never fall back to [].
  }
  return {
    positions: [],
    pendings: [],
    complete: false,
    issues: issues.length ? issues : ["snapshot_files_missing"],
    fetchedAt: null,
  };
}

/** File-only. Empty when heartbeat is stale — leftover orders.json is not live. */
export function readPendingOrdersFromDirs(
  dirs: string[],
  freshness?: BridgeFreshness
): BridgePendingOrder[] {
  if (freshness && !canReportConnected(freshness)) return [];
  for (const dir of dirs) {
    const path = join(dir, "orders.json");
    if (!isFile(path)) continue;
    try {
      const parsed = parsePendingOrders(JSON.parse(readFileSync(path, "utf8")));
      return parsed;
    } catch {
      continue;
    }
  }
  return [];
}

/** File-only. Empty when heartbeat is stale — leftover positions.json is not live. */
export function readOpenPositionsFromDirs(
  dirs: string[],
  freshness?: BridgeFreshness
): BridgeOpenPosition[] {
  if (freshness && !canReportConnected(freshness)) return [];
  for (const dir of dirs) {
    const path = join(dir, "positions.json");
    if (!isFile(path)) continue;
    try {
      return parseOpenPositions(JSON.parse(readFileSync(path, "utf8")));
    } catch {
      continue;
    }
  }
  return [];
}
