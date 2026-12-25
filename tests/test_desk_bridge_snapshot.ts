import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readBridgeOrderResult, readBridgeSnapshotFromDirs } from "../apps/seven-desk/src/lib/bridge-orders-read.ts";
import { wsfSnapshotProvenance } from "../apps/seven-desk/src/lib/wsf/provenance.ts";
import {
  commonBridgeDirs,
  controlPresentInDirs,
} from "../apps/seven-desk/src/lib/live-order/common-bridge.ts";
import { validateDestinationBrokerSnapshot } from "../apps/seven-desk/src/lib/ftmo/follow-execute.ts";

const dir = mkdtempSync(join(tmpdir(), "seven-desk-bridge-"));
const positionsPath = join(dir, "positions.json");
const ordersPath = join(dir, "orders.json");
const oldest = 1_700_000_000_000;
const newer = oldest + 2_000;

writeFileSync(
  positionsPath,
  JSON.stringify({
    positions: [
      {
        ticket: 42,
        symbol: "EURUSD",
        side: "buy",
        volume: 0.01,
        open_price: 1.08,
        stop_loss: 1.0,
        take_profit: 3.0,
        profit: 0,
        magic: 0,
        status: "open",
      },
    ],
  })
);
writeFileSync(ordersPath, JSON.stringify({ orders: [] }));
utimesSync(positionsPath, new Date(oldest), new Date(oldest));
utimesSync(ordersPath, new Date(newer), new Date(newer));

const complete = readBridgeSnapshotFromDirs([dir]);
assert.equal(complete.complete, true);
assert.equal(complete.issues.length, 0);
assert.equal(complete.fetchedAt, new Date(oldest).toISOString());
assert.equal(complete.positions[0]?.ticket, 42);
assert.equal(complete.pendings.length, 0);

writeFileSync(
  join(dir, "desk_live_order_result.json"),
  JSON.stringify({
    request_id: "req-42",
    ok: true,
    stage: "modify",
    reason: "seven-desk modify",
    ticket: 42,
    position: 42,
    sl: 1.0,
    tp: 3.0,
  })
);
const ack = readBridgeOrderResult([dir]);
assert.equal(ack?.requestId, "req-42");
assert.equal(ack?.ok, true);
assert.equal(ack?.ticket, 42);
assert.equal(ack?.position, 42);
assert.equal(ack?.sl, 1.0);
assert.equal(ack?.tp, 3.0);
assert.ok(ack?.fetchedAt);

rmSync(ordersPath);
const missing = readBridgeSnapshotFromDirs([dir]);
assert.equal(missing.complete, false);
assert.equal(missing.fetchedAt, null);
assert.ok(missing.issues.includes("orders_unreadable"));

writeFileSync(ordersPath, "{not-json");
const malformed = readBridgeSnapshotFromDirs([dir]);
assert.equal(malformed.complete, false);
assert.equal(malformed.fetchedAt, null);
assert.ok(malformed.issues.includes("orders_unreadable"));

writeFileSync(positionsPath, JSON.stringify({ positions: [null] }));
writeFileSync(ordersPath, JSON.stringify({ orders: [] }));
utimesSync(positionsPath, new Date(oldest), new Date(oldest));
utimesSync(ordersPath, new Date(newer), new Date(newer));
const malformedPositionRow = readBridgeSnapshotFromDirs([dir]);
assert.equal(malformedPositionRow.complete, false);
assert.equal(malformedPositionRow.fetchedAt, null);
assert.ok(malformedPositionRow.issues.includes("malformed_snapshot_rows"));

writeFileSync(
  positionsPath,
  JSON.stringify({
    positions: [
      {
        ticket: 42,
        symbol: "EURUSD",
        side: "buy",
        volume: 0.01,
        open_price: 1.08,
        stop_loss: "garbage",
        take_profit: 3.0,
        profit: 0,
        magic: 0,
        status: "open",
      },
    ],
  })
);
writeFileSync(ordersPath, JSON.stringify({ orders: [] }));
utimesSync(positionsPath, new Date(oldest), new Date(oldest));
utimesSync(ordersPath, new Date(newer), new Date(newer));
const malformedPositionField = readBridgeSnapshotFromDirs([dir]);
assert.equal(malformedPositionField.complete, false);
assert.equal(malformedPositionField.fetchedAt, null);
assert.ok(malformedPositionField.issues.includes("malformed_snapshot_rows"));

writeFileSync(
  positionsPath,
  JSON.stringify({
    positions: [
      {
        ticket: 42,
        symbol: "EURUSD",
        side: "buy",
        volume: 0.01,
        open_price: 1.08,
        take_profit: 3.0,
        profit: 0,
        magic: 0,
        status: "open",
      },
    ],
  })
);
const missingPositionField = readBridgeSnapshotFromDirs([dir]);
assert.equal(missingPositionField.complete, false);
assert.equal(missingPositionField.fetchedAt, null);
assert.ok(missingPositionField.issues.includes("malformed_snapshot_rows"));

writeFileSync(
  positionsPath,
  JSON.stringify({
    positions: [
      {
        ticket: 42,
        symbol: "EURUSD",
        side: "buy",
        volume: 0.01,
        open_price: 1.08,
        stop_loss: 1.0,
        take_profit: 3.0,
        profit: 0,
        magic: 0,
        status: "open",
      },
    ],
  })
);
writeFileSync(ordersPath, JSON.stringify({ orders: [{}] }));
utimesSync(positionsPath, new Date(oldest), new Date(oldest));
utimesSync(ordersPath, new Date(newer), new Date(newer));
const malformedPendingRow = readBridgeSnapshotFromDirs([dir]);
assert.equal(malformedPendingRow.complete, false);
assert.equal(malformedPendingRow.fetchedAt, null);
assert.ok(malformedPendingRow.issues.includes("malformed_snapshot_rows"));

writeFileSync(ordersPath, JSON.stringify({ orders: [] }));
utimesSync(ordersPath, new Date(newer), new Date(newer));
const nowMs = oldest + 5_000;
const validReport = {
  connectionStatus: "connected",
  login: "149736",
  server: "WSFmarkets-Server",
  fetchedAt: complete.fetchedAt,
  openPositions: [
    {
      ticket: 42,
      symbol: "EURUSD",
      side: "buy",
      volume: 0.01,
      open_price: 1.08,
      stop_loss: 1.0,
      take_profit: 3.0,
      profit: 0,
      magic: 0,
      status: "open",
    },
  ],
  pendingOrders: [],
  snapshotComplete: true,
  snapshotIssues: [],
};

assert.equal(
  validateDestinationBrokerSnapshot("wsf", validReport, {
    nowMs,
    notBeforeMs: oldest - 1_000,
  }).ok,
  true
);
assert.deepEqual(
  validateDestinationBrokerSnapshot("wsf", validReport, {
    nowMs,
    notBeforeMs: oldest,
  }),
  { ok: false, reason: "pre_dispatch_snapshot" }
);
assert.deepEqual(
  validateDestinationBrokerSnapshot("wsf", validReport, {
    nowMs,
    notBeforeMs: Number.NaN,
  }),
  { ok: false, reason: "invalid_dispatched_at" }
);
assert.deepEqual(
  validateDestinationBrokerSnapshot("wsf", validReport, {
    nowMs,
    notBeforeMs: 1_700_000_000,
  }),
  { ok: false, reason: "invalid_dispatched_at" }
);
assert.deepEqual(
  validateDestinationBrokerSnapshot("wsf", validReport, {
    nowMs: Number.NaN,
  }),
  { ok: false, reason: "invalid_now" }
);
assert.deepEqual(
  validateDestinationBrokerSnapshot(
    "wsf",
    { ...validReport, fetchedAt: new Date(nowMs + 5_000).toISOString() },
    { nowMs }
  ),
  { ok: false, reason: "future_snapshot" }
);
assert.deepEqual(
  validateDestinationBrokerSnapshot(
    "wsf",
    { ...validReport, snapshotComplete: false },
    { nowMs }
  ),
  { ok: false, reason: "snapshot_incomplete" }
);

assert.deepEqual(
  wsfSnapshotProvenance({
    fileComplete: true,
    fileLogin: "149736",
    fileAccountId: "149736",
    filePositionCount: 1,
    archCliPositionCount: 0,
    connectPositionCount: 0,
    liveBalanceLogin: "149736",
    liveBalanceAccountId: "149736",
  }),
  { complete: true, issues: [] }
);
assert.deepEqual(
  wsfSnapshotProvenance({
    fileComplete: true,
    fileLogin: "149736",
    fileAccountId: "149736",
    filePositionCount: 1,
    archCliPositionCount: 1,
    connectPositionCount: 0,
    liveBalanceLogin: "149736",
    liveBalanceAccountId: "149736",
  }),
  { complete: false, issues: ["mixed_snapshot_sources"] }
);
assert.deepEqual(
  wsfSnapshotProvenance({
    fileComplete: true,
    fileLogin: "149736",
    fileAccountId: "149736",
    filePositionCount: 0,
    archCliPositionCount: 0,
    connectPositionCount: 0,
    liveBalanceLogin: "999",
    liveBalanceAccountId: "999",
  }),
  { complete: false, issues: ["mixed_snapshot_identity"] }
);

const commonPrefix = mkdtempSync(join(tmpdir(), "seven-desk-common-"));
const commonDir = join(
  commonPrefix,
  "drive_c/users/test/AppData/Roaming/MetaQuotes/Terminal/Common/Files/mt5_arch"
);
mkdirSync(commonDir, { recursive: true });
writeFileSync(join(commonDir, "control.json"), '{"inhibited":true}\n');
assert.deepEqual(commonBridgeDirs(commonPrefix), [commonDir]);
assert.equal(controlPresentInDirs(commonBridgeDirs(commonPrefix)), true);
rmSync(commonPrefix, { recursive: true, force: true });

rmSync(dir, { recursive: true, force: true });
console.log("test_desk_bridge_snapshot ok");
