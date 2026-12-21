import assert from "node:assert/strict";
import { parseOpenPositions, parsePendingOrders } from "../apps/seven-desk/src/lib/bridge-orders.ts";
import {
  reconstructFollowSession,
  upsertSnapshotPendings,
  upsertSnapshotPositions,
  type FollowSession,
} from "../apps/seven-desk/src/lib/copy-engine.ts";
import {
  planFtmoFollowPoll,
  runFtmoFollowPoll,
} from "../apps/seven-desk/src/lib/ftmo/follow-poll.ts";
import { planFtmoProbeIngest } from "../apps/seven-desk/src/lib/ftmo/probe-ingest.ts";
import {
  getFollowGeneration,
  setFtmoFollowTerminal,
} from "../apps/seven-desk/src/lib/desk-store.ts";
import { validateFtmoFollowSnapshot } from "../apps/seven-desk/src/lib/ftmo/snapshot.ts";
import { ACCOUNT_IDS, seedDesk } from "../apps/seven-desk/src/lib/seed.ts";
import type { DeskState } from "../apps/seven-desk/src/lib/types.ts";

const NOW = Date.parse("2026-12-21T12:00:00.000Z");

function deskWithFollowRow(
  ticket: number,
  levels: { sl?: number | null; tp?: number | null; followOrigin?: boolean } = {}
): DeskState {
  const desk = seedDesk();
  return {
    ...desk,
    ftmoFollowTerminal: true,
    positions: [
      {
        id: `pos_ftmo_${ticket}`,
        accountId: ACCOUNT_IDS.ftmo,
        symbol: "EURUSD",
        side: "buy",
        lots: 0.01,
        entry: 1.08,
        sl: levels.sl ?? null,
        tp: levels.tp ?? null,
        openedAt: 1,
        mark: 1.08,
        pnl: 0,
        liveBroker: "ftmo",
        liveOrder: ticket,
        leftover: false,
        groupId: `grp_follow_${ticket}`,
        orderType: "market",
        ...(levels.followOrigin === undefined ? { followOrigin: true } : { followOrigin: levels.followOrigin }),
      },
    ],
  };
}

function report(overrides: Record<string, unknown> = {}) {
  return {
    source: "operator-env",
    fetchedAt: new Date(NOW - 1_000).toISOString(),
    connectionStatus: "connected",
    login: "541163357",
    server: "FTMO-Server4",
    snapshotComplete: true,
    snapshotIssues: [],
    openPositions: parseOpenPositions({
      positions: [
        {
          ticket: 42,
          symbol: "EURUSD",
          side: "buy",
          volume: 0.01,
          open_price: 1.08,
          stop_loss: 1.1,
          take_profit: 3.0,
          profit: 0,
          magic: 0,
          status: "open",
        },
      ],
    }),
    pendingOrders: parsePendingOrders({ orders: [] }),
    ...overrides,
  };
}

// A01: SL modification propagates through the same run sequence as the runtime.
{
  let desk = deskWithFollowRow(42, { sl: 1.0, tp: 3.0 });
  let session: FollowSession = reconstructFollowSession(desk.positions);
  const executed: string[] = [];
  const result = await runFtmoFollowPoll({
    fetchReport: async () => report(),
    isArmed: () => true,
    getGeneration: () => 1,
    getDesk: () => desk,
    getSession: () => session,
    applyPlan: (plan) => {
      desk = upsertSnapshotPositions(
        upsertSnapshotPendings(desk, ACCOUNT_IDS.ftmo, "ftmo", plan.pendings),
        ACCOUNT_IDS.ftmo,
        "ftmo",
        plan.positions
      );
      session = plan.diff.next;
    },
    executeActions: async (plan) => {
      for (const action of plan.diff.actions) executed.push(action.kind);
    },
    nowMs: () => NOW,
  });
  assert.equal(result.status, "ok");
  assert.deepEqual(executed, ["modify"], "A01 modify propagates after ingestion sequence");
  // Reproduce the old bug: diffing after ingestion sees no change.
  const afterIngest = planFtmoFollowPoll({
    report: report(),
    armed: true,
    desk,
    session: reconstructFollowSession(desk.positions),
    nowMs: NOW,
  });
  assert.equal(afterIngest.ok, true);
  if (afterIngest.ok) {
    assert.equal(
      afterIngest.plan.diff.actions.filter((a) => a.kind === "modify").length,
      0,
      "sanity: post-ingestion diff loses the modification"
    );
  }
}

// A02: TP modification propagates after disarm/rearm reconstruction.
{
  let desk = deskWithFollowRow(42, { sl: 1.0, tp: 3.0 });
  let session: FollowSession = reconstructFollowSession(desk.positions);
  const executed: Array<{ kind: string; tp?: number | null }> = [];
  const result = await runFtmoFollowPoll({
    fetchReport: async () =>
      report({
        openPositions: parseOpenPositions({
          positions: [{ ticket: 42, symbol: "EURUSD", side: "buy", volume: 0.01, open_price: 1.08, stop_loss: 1.0, take_profit: 3.5, profit: 0, magic: 0, status: "open" }],
        }),
      }),
    isArmed: () => true,
    getGeneration: () => 1,
    getDesk: () => desk,
    getSession: () => session,
    applyPlan: (plan) => {
      desk = upsertSnapshotPositions(
        upsertSnapshotPendings(desk, ACCOUNT_IDS.ftmo, "ftmo", plan.pendings),
        ACCOUNT_IDS.ftmo,
        "ftmo",
        plan.positions
      );
      session = plan.diff.next;
    },
    executeActions: async (plan) => {
      for (const action of plan.diff.actions) executed.push(action);
    },
    nowMs: () => NOW,
  });
  assert.equal(result.status, "ok");
  assert.equal(executed.length, 1, "A02 TP modify after rearm");
  assert.equal(executed[0]?.kind, "modify");
  assert.equal(executed[0]?.tp, 3.5);
}

// A03/A04: missing arrays suspend without ingestion, reconciliation, or actions.
for (const [label, overrides, reason] of [
  ["A03", { openPositions: undefined }, "missing_open_positions"],
  ["A04", { pendingOrders: undefined }, "missing_pending_orders"],
] as const) {
  const desk = deskWithFollowRow(42);
  const session = reconstructFollowSession(desk.positions);
  let applied = false;
  let executed = false;
  const result = await runFtmoFollowPoll({
    fetchReport: async () => report(overrides),
    isArmed: () => true,
    getGeneration: () => 1,
    getDesk: () => desk,
    getSession: () => session,
    applyPlan: () => { applied = true; },
    executeActions: async () => { executed = true; },
    nowMs: () => NOW,
  });
  assert.deepEqual(result, { status: "suspended", reason }, label);
  assert.equal(applied, false, `${label} no ingestion`);
  assert.equal(executed, false, `${label} no actions`);
  assert.equal(session.followGroups.get(42), "grp_follow_42", `${label} session preserved`);
}

// A05: disconnected and stale snapshots preserve managed relationships.
for (const [label, overrides] of [
  ["disconnected", { connectionStatus: "disconnected" }],
  ["stale", { fetchedAt: new Date(NOW - 120_000).toISOString() }],
  ["incomplete", { snapshotComplete: false }],
] as const) {
  const desk = deskWithFollowRow(42);
  const session = reconstructFollowSession(desk.positions);
  let applied = false;
  let executed = false;
  const result = await runFtmoFollowPoll({
    fetchReport: async () => report(overrides),
    isArmed: () => true,
    getGeneration: () => 1,
    getDesk: () => desk,
    getSession: () => session,
    applyPlan: () => { applied = true; },
    executeActions: async () => { executed = true; },
    nowMs: () => NOW,
  });
  assert.equal(result.status, "suspended", label);
  assert.equal(applied, false, `${label} no ingestion`);
  assert.equal(executed, false, `${label} no actions`);
  assert.equal(desk.positions.length, 1, `${label} desk rows preserved`);
  assert.equal(session.followGroups.get(42), "grp_follow_42", `${label} follow group preserved`);
}

// A06: legacy rows without positive followOrigin remain unmanaged.
{
  const desk = deskWithFollowRow(42, { followOrigin: undefined as unknown as boolean });
  const legacy = { ...desk.positions[0], followOrigin: undefined };
  const legacyDesk = { ...desk, positions: [legacy] };
  const session = reconstructFollowSession(legacyDesk.positions);
  assert.equal(session.followGroups.size, 0, "A06 legacy row not reconstructed");
  const planned = planFtmoFollowPoll({
    report: report({
      openPositions: parseOpenPositions({
        positions: [{ ticket: 42, symbol: "EURUSD", side: "buy", volume: 0.01, open_price: 1.08, stop_loss: 1.2, take_profit: 3.0, profit: 0, magic: 0, status: "open" }],
      }),
    }),
    armed: true,
    desk: legacyDesk,
    session,
    nowMs: NOW,
  });
  assert.equal(planned.ok, true);
  if (planned.ok) {
    assert.equal(
      planned.plan.diff.actions.length,
      0,
      "A06 ambiguous legacy position receives no automatic management"
    );
  }
}

// A07: disarm during an outstanding poll prevents ingestion and execution.
{
  const desk = deskWithFollowRow(42);
  const session = reconstructFollowSession(desk.positions);
  let armed = true;
  let generation = 1;
  let applied = false;
  let executed = false;
  let release: (value: unknown) => void = () => {};
  const pending = new Promise<unknown>((resolve) => { release = resolve; });
  const runPromise = runFtmoFollowPoll({
    fetchReport: () => pending,
    isArmed: () => armed,
    getGeneration: () => generation,
    getDesk: () => desk,
    getSession: () => session,
    applyPlan: () => { applied = true; },
    executeActions: async () => { executed = true; },
    nowMs: () => NOW,
  });
  armed = false;
  generation += 1;
  release(report());
  assert.deepEqual(await runPromise, { status: "disarmed" }, "A07 disarm during fetch");
  assert.equal(applied, false, "A07 no ingestion");
  assert.equal(executed, false, "A07 no execution");
}

// A07b: disarm followed by immediate rearm invalidates the old poll epoch.
{
  const desk = deskWithFollowRow(42, { sl: 1.0, tp: 3.0 });
  const session = reconstructFollowSession(desk.positions);
  let armed = true;
  let generation = 1;
  let applied = false;
  let executed = false;
  let release: (value: unknown) => void = () => {};
  const pending = new Promise<unknown>((resolve) => { release = resolve; });
  const runPromise = runFtmoFollowPoll({
    fetchReport: () => pending,
    isArmed: () => armed,
    getGeneration: () => generation,
    getDesk: () => desk,
    getSession: () => session,
    applyPlan: () => { applied = true; },
    executeActions: async () => { executed = true; },
    nowMs: () => NOW,
  });
  armed = false;
  generation += 1;
  armed = true;
  generation += 1;
  release(report());
  assert.deepEqual(await runPromise, { status: "disarmed" }, "A07b stale epoch rejected");
  assert.equal(applied, false, "A07b no ingestion");
  assert.equal(executed, false, "A07b no execution");
}

// Probe/follow single-writer tests in both polling orders.
{
  // Card probe first while armed: it must not touch the authoritative desk.
  let desk = deskWithFollowRow(42, { sl: 1.0, tp: 3.0 });
  let session = reconstructFollowSession(desk.positions);
  const beforeCard = desk;
  const cardPlan = planFtmoProbeIngest({ report: report(), followArmed: true, nowMs: NOW });
  assert.equal(cardPlan.ok, false, "armed card probe is display-only");
  assert.equal(desk, beforeCard);
  const executed: string[] = [];
  const runtimeFirst = await runFtmoFollowPoll({
    fetchReport: async () => report(),
    isArmed: () => true,
    getGeneration: () => 1,
    getDesk: () => desk,
    getSession: () => session,
    applyPlan: (plan) => {
      desk = upsertSnapshotPositions(
        upsertSnapshotPendings(desk, ACCOUNT_IDS.ftmo, "ftmo", plan.pendings),
        ACCOUNT_IDS.ftmo,
        "ftmo",
        plan.positions
      );
      session = plan.diff.next;
    },
    executeActions: async (plan) => {
      for (const action of plan.diff.actions) executed.push(action.kind);
    },
    nowMs: () => NOW,
  });
  assert.equal(runtimeFirst.status, "ok");
  assert.deepEqual(executed, ["modify"], "card-first still propagates modify");

  // Runtime first while armed, then card probe: card must not overwrite.
  const afterRuntime = desk;
  const cardAfter = planFtmoProbeIngest({ report: report(), followArmed: true, nowMs: NOW });
  assert.equal(cardAfter.ok, false, "armed card probe after runtime is display-only");
  assert.equal(desk, afterRuntime, "card does not rewrite desk positions while armed");

  // Unarmed card probe remains the normal writer.
  const unarmed = planFtmoProbeIngest({ report: report(), followArmed: false, nowMs: NOW });
  assert.equal(unarmed.ok, true, "unarmed card probe ingests valid snapshot");
}

// A08: repeated snapshots produce no duplicate actions.
{
  let desk = deskWithFollowRow(42, { sl: 1.0, tp: 3.0 });
  let session: FollowSession = reconstructFollowSession(desk.positions);
  const executed: string[] = [];
  const deps = {
    fetchReport: async () => report(),
    isArmed: () => true,
    getGeneration: () => 1,
    getDesk: () => desk,
    getSession: () => session,
    applyPlan: (plan: { positions: typeof desk.positions; pendings: typeof desk.positions; diff: { next: FollowSession } }) => {
      desk = upsertSnapshotPositions(
        upsertSnapshotPendings(desk, ACCOUNT_IDS.ftmo, "ftmo", plan.pendings as never),
        ACCOUNT_IDS.ftmo,
        "ftmo",
        plan.positions as never
      );
      session = plan.diff.next;
    },
    executeActions: async (plan: { diff: { actions: Array<{ kind: string }> } }) => {
      for (const action of plan.diff.actions) executed.push(action.kind);
    },
    nowMs: () => NOW,
  };
  const first = await runFtmoFollowPoll(deps);
  const second = await runFtmoFollowPoll(deps);
  assert.equal(first.status, "ok", "A08 first poll ok");
  assert.equal(second.status, "ok", "A08 second poll ok");
  assert.deepEqual(executed, ["modify"], "A08 repeated snapshot has no duplicate action");
}

// Validator completeness gate.
{
  assert.equal(validateFtmoFollowSnapshot(report(), { nowMs: NOW }).ok, true);
  assert.deepEqual(
    validateFtmoFollowSnapshot(report({ snapshotComplete: false }), { nowMs: NOW }),
    { ok: false, reason: "snapshot_incomplete" }
  );
}

// Store arm/disarm transitions advance the follow epoch.
{
  const before = getFollowGeneration();
  setFtmoFollowTerminal(true);
  const armed = getFollowGeneration();
  setFtmoFollowTerminal(false);
  const disarmed = getFollowGeneration();
  assert.ok(armed > before, "arm advances follow generation");
  assert.ok(disarmed > armed, "disarm advances follow generation");
}

console.log("test_desk_ftmo_follow_lifecycle ok");
