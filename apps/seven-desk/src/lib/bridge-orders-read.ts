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
  /** Oldest component file mtime, or null when the pair is incomplete. */
  fetchedAt: string | null;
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
