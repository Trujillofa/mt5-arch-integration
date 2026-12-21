import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import {
  parseOpenPositions,
  parsePendingOrders,
  type BridgeOpenPosition,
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
    return { positions: [], pendings: [], complete: false, issues: ["bridge_not_connected"] };
  }
  for (const dir of dirs) {
    const positionsPath = join(dir, "positions.json");
    const ordersPath = join(dir, "orders.json");
    const positionsList = isFile(positionsPath) ? readArrayFile(positionsPath, "positions") : null;
    const ordersList = isFile(ordersPath) ? readArrayFile(ordersPath, "orders") : null;
    if (positionsList === null) issues.push("positions_unreadable");
    if (ordersList === null) issues.push("orders_unreadable");
    if (positionsList !== null && ordersList !== null) {
      return {
        positions: parseOpenPositions({ positions: positionsList }),
        pendings: parsePendingOrders({ orders: ordersList }),
        complete: true,
        issues: [],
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
