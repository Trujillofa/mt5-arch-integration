import assert from "node:assert/strict";
import { parseOpenPositions, parsePendingOrders } from "../apps/seven-desk/src/lib/bridge-orders.ts";
import {
  applyFollowMasterLevels,
  applyLiveModify,
  reconstructFollowSession,
  upsertSnapshotPendings,
  upsertSnapshotPositions,
  type FollowSession,
} from "../apps/seven-desk/src/lib/copy-engine.ts";
import {
  planFtmoFollowPoll,
  runFtmoFollowPoll,
} from "../apps/seven-desk/src/lib/ftmo/follow-poll.ts";
import {
  executeFtmoFollowPlan,
  reconcileFollowObligation,
  type FollowExecutionPort,
  type FollowOrderRequest,
} from "../apps/seven-desk/src/lib/ftmo/follow-execute.ts";
import { planFtmoProbeIngest } from "../apps/seven-desk/src/lib/ftmo/probe-ingest.ts";
import {
  getFollowGeneration,
  setFtmoFollowTerminal,
} from "../apps/seven-desk/src/lib/desk-store.ts";
import { validateFtmoFollowSnapshot } from "../apps/seven-desk/src/lib/ftmo/snapshot.ts";
import { ACCOUNT_IDS, seedDesk } from "../apps/seven-desk/src/lib/seed.ts";
import type { LiveBroker, LiveOrderResult } from "../apps/seven-desk/src/lib/live-order/types.ts";
import type { DeskState, Position } from "../apps/seven-desk/src/lib/types.ts";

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

// R01-R10 final acceptance regressions.
function okResult(): LiveOrderResult {
  return {
    ok: true,
    source: "seven-desk",
    endpoint: "",
    requestId: "",
    stage: "ok",
    reason: "",
    login: null,
    server: null,
    winePrefix: "",
    holdMs: 1,
  };
}

function failResult(stage: string, reason: string): LiveOrderResult {
  return { ...okResult(), ok: false, stage, reason };
}

function reportWithLevels(sl: number, tp: number, empty = false) {
  return report(
    empty
      ? {
          openPositions: parseOpenPositions({ positions: [] }),
          pendingOrders: parsePendingOrders({ orders: [] }),
        }
      : {
          openPositions: parseOpenPositions({
            positions: [
              {
                ticket: 42,
                symbol: "EURUSD",
                side: "buy",
                volume: 0.01,
                open_price: 1.08,
                stop_loss: sl,
                take_profit: tp,
                profit: 0,
                magic: 0,
                status: "open",
              },
            ],
          }),
        }
  );
}

function slaveLeg(
  id: string,
  broker: LiveBroker,
  accountId: string,
  groupId: string,
  ticket: number,
  sl: number | null,
  tp: number | null,
  opts: { pending?: boolean; symbol?: string; orderType?: Position["orderType"] } = {}
): Position {
  return {
    id,
    accountId,
    symbol: opts.symbol ?? "EURUSD",
    side: "buy",
    lots: 0.01,
    entry: 1.08,
    sl,
    tp,
    openedAt: 1,
    mark: 1.08,
    pnl: 0,
    liveBroker: broker,
    liveOrder: ticket,
    livePending: opts.pending ?? false,
    fromSnapshot: true,
    leftover: false,
    orderType: opts.orderType ?? (opts.pending ? "buy_limit" : "market"),
    groupId,
  };
}

function deskWithLegs(legs: Position[], levels: { sl?: number | null; tp?: number | null } = {}): DeskState {
  return {
    ...deskWithFollowRow(42, { sl: levels.sl ?? 1.0, tp: levels.tp ?? 3.0 }),
    positions: [
      ...deskWithFollowRow(42, { sl: levels.sl ?? 1.0, tp: levels.tp ?? 3.0 }).positions,
      ...legs,
    ],
  };
}

interface FollowHarnessOptions {
  initialDesk: DeskState;
  initialSession?: FollowSession;
  postOrder: (
    broker: LiveBroker,
    action: "open" | "close" | "cancel" | "modify",
    input: FollowOrderRequest
  ) => Promise<LiveOrderResult>;
  probeBroker?: (broker: LiveBroker) => Promise<unknown>;
  armed?: boolean;
  generation?: number;
  catchup?: string[];
  now?: () => number;
}

function makeFollowHarness(options: FollowHarnessOptions) {
  let desk = options.initialDesk;
  let session = options.initialSession ?? reconstructFollowSession(desk.positions);
  let armed = options.armed ?? true;
  let generation = options.generation ?? 1;
  const now = options.now ?? (() => NOW);
  const calls: Array<{ broker: LiveBroker; action: string; input: FollowOrderRequest }> = [];
  const probeCalls: LiveBroker[] = [];
  const actionErrors: Array<string | null> = [];
  const port: FollowExecutionPort = {
    getDesk: () => desk,
    getSession: () => session,
    postOrder: async (broker, action, input) => {
      calls.push({ broker, action, input });
      return options.postOrder(broker, action, input);
    },
    probeBroker: options.probeBroker
      ? async (broker) => {
          probeCalls.push(broker);
          return options.probeBroker!(broker);
        }
      : undefined,
    now: () => now(),
    placeFollowMaster: () => {},
    applyFollowTicketFill: () => {},
    applyFollowLevels: (groupId, sl, tp) => {
      desk = applyFollowMasterLevels(desk, groupId, sl, tp);
    },
    applyPositionModify: (positionId, sl, tp) => {
      desk = applyLiveModify(desk, positionId, sl, tp);
    },
    applyLiveCopyResult: () => {},
    dropLiveDeskRow: (positionId) => {
      desk = { ...desk, positions: desk.positions.filter((row) => row.id !== positionId) };
    },
    flattenPosition: (positionId) => {
      desk = { ...desk, positions: desk.positions.filter((row) => row.id !== positionId) };
      return null;
    },
    markLiveCloseFailed: () => {},
    recordLiveHttpBlotter: () => {},
    patchDesk: (updater) => {
      desk = updater(desk);
    },
    resolveGroup: () => {},
    markFollowSlaveCatchup: () => {},
    takeFollowSlaveCatchup: () => options.catchup ?? [],
    fanOutLiveSlaves: async () => {},
    setActionError: (message) => {
      actionErrors.push(message);
    },
    pendingReasonFor: () => "pending",
  };
  async function run(reportValue: unknown) {
    return runFtmoFollowPoll({
      fetchReport: async () => reportValue,
      isArmed: () => armed,
      getGeneration: () => generation,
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
      executeActions: (plan, isStillArmed) => executeFtmoFollowPlan(plan, isStillArmed, port),
      nowMs: () => now(),
    });
  }
  return {
    get desk() {
      return desk;
    },
    get session() {
      return session;
    },
    get calls() {
      return calls;
    },
    get probeCalls() {
      return probeCalls;
    },
    get actionErrors() {
      return actionErrors;
    },
    setArmed(value: boolean) {
      armed = value;
    },
    bumpGeneration() {
      generation += 1;
    },
    run,
  };
}

function row(desk: DeskState, id: string): Position {
  const found = desk.positions.find((item) => item.id === id);
  assert.ok(found, `row ${id} present`);
  return found;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

const WSF_LOGIN = "149736";
const WSF_SERVER = "WSFmarkets-Server";

function destinationReport(
  positions: Array<Record<string, unknown>>,
  pendings: Array<Record<string, unknown>> = [],
  overrides: Record<string, unknown> = {}
) {
  return {
    connectionStatus: "connected",
    login: WSF_LOGIN,
    server: WSF_SERVER,
    fetchedAt: new Date(NOW + 1).toISOString(),
    openPositions: positions,
    pendingOrders: pendings,
    snapshotComplete: true,
    snapshotIssues: [],
    ...overrides,
  };
}

// R01/R04/R08: rejected SL modify stays unresolved, preserves the successful
// destination, and is retried on an identical master snapshot.
{
  let failOnce = true;
  const h = makeFollowHarness({
    initialDesk: deskWithLegs([
      slaveLeg("leg_wsf", "wsf", ACCOUNT_IDS.wsf, "grp_follow_42", 742, 1.0, 3.0),
      slaveLeg("leg_fn", "fundednext", ACCOUNT_IDS.fundednext, "grp_follow_42", 842, 1.0, 3.0),
    ]),
    postOrder: async (broker) => {
      if (broker === "wsf" && failOnce) {
        failOnce = false;
        return failResult("modify", "R01 slave rejected modify");
      }
      return okResult();
    },
  });
  const first = await h.run(reportWithLevels(1.1, 3.0));
  assert.equal(first.status, "ok", "R01 first poll ok");
  assert.equal(h.calls.length, 2, "R01 both destinations attempted");
  const wsfObligation = h.session.obligations.get("modify:leg_wsf");
  assert.ok(wsfObligation, "R01 rejected destination remains unresolved");
  assert.equal(wsfObligation?.status, "rejected", "R01 status rejected");
  assert.equal(row(h.desk, "leg_fn").sl, 1.1, "R04 successful destination keeps desired SL");
  assert.equal(row(h.desk, "leg_wsf").sl, 1.0, "R01 failed destination keeps confirmed levels");
  assert.equal(h.session.obligations.get("modify:leg_fn"), undefined, "R04 successful resolved");

  const second = await h.run(reportWithLevels(1.1, 3.0));
  assert.equal(second.status, "ok", "R01 second poll ok");
  assert.equal(h.calls.length, 3, "R08 identical snapshot detects outstanding obligation");
  assert.equal(h.calls[2]?.broker, "wsf", "R04 retries only failed destination");
  assert.equal(h.calls[2]?.action, "modify");
  assert.equal(row(h.desk, "leg_wsf").sl, 1.1, "R01 retry applies desired SL");
  assert.equal(row(h.desk, "leg_fn").sl, 1.1, "R04 successful destination preserved");
  assert.equal(h.session.obligations.all().length, 0, "R01 obligation resolved after retry");
}
{
  let failOnce = true;
  const h = makeFollowHarness({
    initialDesk: deskWithLegs([
      slaveLeg("leg_wsf", "wsf", ACCOUNT_IDS.wsf, "grp_follow_42", 742, 1.0, 3.0),
    ]),
    postOrder: async () => {
      if (failOnce) {
        failOnce = false;
        return failResult("modify", "R02 TP rejected");
      }
      return okResult();
    },
  });
  await h.run(reportWithLevels(1.0, 3.5));
  assert.equal(h.session.obligations.get("modify:leg_wsf")?.desiredTp, 3.5, "R02 TP obligation stored");
  assert.equal(row(h.desk, "leg_wsf").tp, 3.0, "R02 failed TP keeps old destination TP");
  await h.run(reportWithLevels(1.0, 3.5));
  assert.equal(h.calls.length, 2, "R02 identical snapshot retries TP");
  assert.equal(row(h.desk, "leg_wsf").tp, 3.5, "R02 retry confirms TP");
  assert.equal(h.session.obligations.all().length, 0, "R02 obligation cleared");
}

// R03: timeout requires destination reconciliation before retry.
{
  let firstTimedOut = false;
  const probeSnapshots: Array<unknown> = [];
  let probeIndex = 0;
  const h = makeFollowHarness({
    initialDesk: deskWithLegs([
      slaveLeg("leg_wsf", "wsf", ACCOUNT_IDS.wsf, "grp_follow_42", 742, 1.0, 3.0),
    ]),
    postOrder: async () => {
      if (!firstTimedOut) {
        firstTimedOut = true;
        return failResult("timeout", "client deadline — no response");
      }
      return okResult();
    },
    probeBroker: async () => probeSnapshots[probeIndex++] ?? null,
  });
  await h.run(reportWithLevels(1.1, 3.0));
  assert.equal(h.calls.length, 1, "R03 first attempt dispatched");
  assert.equal(h.session.obligations.get("modify:leg_wsf")?.status, "timeout", "R03 timeout recorded");

  // Probe unavailable → must not retry.
  probeSnapshots.push(null);
  await h.run(reportWithLevels(1.1, 3.0));
  assert.equal(h.calls.length, 1, "R03 no blind retry while probe unavailable");
  assert.equal(h.session.obligations.get("modify:leg_wsf")?.status, "timeout", "R03 timeout retained");

  // Probe shows old levels → destination still needs modify → safe to retry.
  probeSnapshots.push(
    destinationReport([
      { ticket: 742, symbol: "EURUSD", side: "buy", volume: 0.01, open_price: 1.08, stop_loss: 1.0, take_profit: 3.0, profit: 0, magic: 0, status: "open" },
    ])
  );
  await h.run(reportWithLevels(1.1, 3.0));
  assert.equal(h.probeCalls.length, 2, "R03 reconciled before retry");
  assert.equal(h.calls.length, 2, "R03 retried after reconciliation");
  assert.equal(row(h.desk, "leg_wsf").sl, 1.1, "R03 retry confirmed");
  assert.equal(h.session.obligations.all().length, 0, "R03 obligation resolved");

  // Timeout whose probe already confirms desired levels resolves without resending.
  let timeoutAgain = true;
  const h2 = makeFollowHarness({
    initialDesk: deskWithLegs([
      slaveLeg("leg_wsf", "wsf", ACCOUNT_IDS.wsf, "grp_follow_42", 742, 1.0, 3.0),
    ]),
    postOrder: async () => {
      if (timeoutAgain) {
        timeoutAgain = false;
        return failResult("timeout", "client deadline");
      }
      return okResult();
    },
    probeBroker: async () =>
      destinationReport([
        { ticket: 742, symbol: "EURUSD", side: "buy", volume: 0.01, open_price: 1.08, stop_loss: 1.1, take_profit: 3.0, profit: 0, magic: 0, status: "open" },
      ]),
  });
  await h2.run(reportWithLevels(1.1, 3.0));
  assert.equal(h2.calls.length, 1, "R03 timeout dispatched once");
  await h2.run(reportWithLevels(1.1, 3.0));
  assert.equal(h2.calls.length, 1, "R03 confirmed-on-broker timeout is not resent");
  assert.equal(row(h2.desk, "leg_wsf").sl, 1.1, "R03 confirmed broker state applied locally");
  assert.equal(h2.session.obligations.all().length, 0, "R03 confirmed timeout resolved");
}

// R05: failed slave close keeps the managed relationship recoverable.
{
  let failWsf = true;
  const h = makeFollowHarness({
    initialDesk: deskWithLegs([
      slaveLeg("leg_wsf", "wsf", ACCOUNT_IDS.wsf, "grp_follow_42", 742, 1.0, 3.0),
      slaveLeg("leg_fn", "fundednext", ACCOUNT_IDS.fundednext, "grp_follow_42", 842, 1.0, 3.0),
    ]),
    postOrder: async (broker, action) => {
      if (broker === "wsf" && action === "close" && failWsf) {
        failWsf = false;
        return failResult("close", "R05 close rejected");
      }
      return okResult();
    },
  });
  const emptyReport = reportWithLevels(1.0, 3.0, true);
  const first = await h.run(emptyReport);
  assert.equal(first.status, "ok", "R05 first close poll ok");
  assert.ok(h.desk.positions.some((r) => r.id === "leg_wsf"), "R05 failed close keeps desk row");
  assert.ok(!h.desk.positions.some((r) => r.id === "leg_fn"), "R05 successful close drops row");
  const closeObligation = h.session.obligations.get("close:leg_wsf");
  assert.equal(closeObligation?.status, "rejected", "R05 failed close remains unresolved");
  assert.equal(h.session.obligations.get("close:leg_fn"), undefined, "R05 successful close resolved");

  const second = await h.run(emptyReport);
  assert.equal(second.status, "ok", "R05 recovery poll ok");
  assert.equal(h.calls.filter((c) => c.action === "close").length, 3, "R05 retries only failed close");
  assert.ok(!h.desk.positions.some((r) => r.id === "leg_wsf"), "R05 retry drops failed row");
  assert.equal(h.session.obligations.all().length, 0, "R05 obligation resolved");
  assert.ok(!h.session.followGroups.has(42), "R05 follow relationship cleared after confirmed close");
}

// R06/R07: disarm and disarm/rearm during the first destination request
// prevent any subsequent dispatch and invalidate the old generation.
for (const [label, rearm] of [
  ["R06", false],
  ["R07", true],
] as const) {
  const first = deferred<LiveOrderResult>();
  const started = deferred<void>();
  const h = makeFollowHarness({
    initialDesk: deskWithLegs([
      slaveLeg("leg_wsf", "wsf", ACCOUNT_IDS.wsf, "grp_follow_42", 742, 1.0, 3.0),
      slaveLeg("leg_fn", "fundednext", ACCOUNT_IDS.fundednext, "grp_follow_42", 842, 1.0, 3.0),
    ]),
    postOrder: async () => {
      started.resolve();
      return first.promise;
    },
  });
  const runPromise = h.run(reportWithLevels(1.1, 3.0));
  await started.promise;
  assert.equal(h.calls.length, 1, `${label} first request in flight`);
  h.setArmed(false);
  h.bumpGeneration();
  if (rearm) {
    h.setArmed(true);
    h.bumpGeneration();
  }
  first.resolve(okResult());
  const result = await runPromise;
  assert.equal(result.status, "disarmed", `${label} old generation cannot finish`);
  assert.equal(h.calls.length, 1, `${label} no subsequent destination dispatch`);
  assert.equal(row(h.desk, "leg_fn").sl, 1.0, `${label} second destination untouched`);
  assert.equal(row(h.desk, "leg_wsf").sl, 1.1, `${label} submitted request result recorded`);

  // After a fresh armed poll the untouched destination is still reconcilable.
  if (rearm) {
    const next = await h.run(reportWithLevels(1.1, 3.0));
    assert.equal(next.status, "ok", "R07 fresh poll can reconcile after rearm");
    assert.equal(h.calls.length, 2, "R07 remaining destination dispatched under new generation");
    assert.equal(h.calls[1]?.broker, "fundednext");
    assert.equal(row(h.desk, "leg_fn").sl, 1.1, "R07 second destination reconciled");
  }
}

// R06b: disarm during the first close request preserves the other destination
// obligation and dispatches no second close until a fresh armed poll.
{
  const first = deferred<LiveOrderResult>();
  const started = deferred<void>();
  let firstClose = true;
  const h = makeFollowHarness({
    initialDesk: deskWithLegs([
      slaveLeg("leg_wsf", "wsf", ACCOUNT_IDS.wsf, "grp_follow_42", 742, 1.0, 3.0),
      slaveLeg("leg_fn", "fundednext", ACCOUNT_IDS.fundednext, "grp_follow_42", 842, 1.0, 3.0),
    ]),
    postOrder: async () => {
      if (firstClose) {
        firstClose = false;
        started.resolve();
        return first.promise;
      }
      return okResult();
    },
  });
  const emptyReport = reportWithLevels(1.0, 3.0, true);
  const runPromise = h.run(emptyReport);
  await started.promise;
  h.setArmed(false);
  h.bumpGeneration();
  first.resolve(okResult());
  await runPromise;
  assert.equal(h.calls.length, 1, "R06b no second close dispatch after disarm");
  assert.ok(!h.desk.positions.some((r) => r.id === "leg_wsf"), "R06b first close confirmed");
  assert.ok(h.desk.positions.some((r) => r.id === "leg_fn"), "R06b second row kept");
  const queued = [...h.session.obligations.all()].find((row) => row.positionId === "leg_fn");
  assert.equal(queued?.status, "queued", "R06b unsubmitted close preserved as unresolved");

  h.setArmed(true);
  h.bumpGeneration();
  const next = await h.run(emptyReport);
  assert.equal(next.status, "ok", "R06b fresh armed poll closes remaining");
  assert.equal(h.calls.length, 2, "R06b second close dispatched once");
  assert.ok(!h.desk.positions.some((r) => r.id === "leg_fn"), "R06b second row closed");
}

// R03b/R11/R12: timed-out close reconciles destination state before retrying;
// disconnected or incomplete destination snapshots cannot confirm closure.
{
  let probeMode: "none" | "disconnected" | "missing" | "present" | "absent" = "none";
  const h = makeFollowHarness({
    initialDesk: deskWithLegs([
      slaveLeg("leg_wsf", "wsf", ACCOUNT_IDS.wsf, "grp_follow_42", 742, 1.0, 3.0),
    ]),
    postOrder: async () => failResult("timeout", "close deadline"),
    probeBroker: async () => {
      if (probeMode === "none") return null;
      if (probeMode === "disconnected") return { connectionStatus: "disconnected" };
      if (probeMode === "missing") {
        return destinationReport([], [], {
          openPositions: undefined,
          pendingOrders: undefined,
        });
      }
      if (probeMode === "present") {
        return destinationReport([
          { ticket: 742, symbol: "EURUSD", side: "buy", volume: 0.01, open_price: 1.08, stop_loss: 1.0, take_profit: 3.0, profit: 0, magic: 0, status: "open" },
        ]);
      }
      return destinationReport([]);
    },
  });
  const emptyReport = reportWithLevels(1.0, 3.0, true);
  await h.run(emptyReport);
  assert.equal(h.calls.length, 1, "R03b close timeout dispatched");
  assert.equal(h.session.obligations.get("close:leg_wsf")?.status, "timeout", "R03b close timeout stored");
  await h.run(emptyReport);
  assert.equal(h.calls.length, 1, "R03b no close retry while probe unavailable");
  probeMode = "disconnected";
  await h.run(emptyReport);
  assert.equal(h.calls.length, 1, "R11 disconnected destination cannot confirm closure");
  assert.ok(h.desk.positions.some((r) => r.id === "leg_wsf"), "R11 close row kept");
  assert.equal(h.session.obligations.get("close:leg_wsf")?.status, "timeout", "R11 close obligation preserved");
  probeMode = "missing";
  await h.run(emptyReport);
  assert.equal(h.calls.length, 1, "R12 missing destination arrays cannot confirm closure");
  assert.ok(h.desk.positions.some((r) => r.id === "leg_wsf"), "R12 close row kept");
  probeMode = "present";
  await h.run(emptyReport);
  assert.equal(h.calls.length, 2, "R03b close retried when destination still open");
  assert.ok(h.desk.positions.some((r) => r.id === "leg_wsf"), "R03b row kept after failed retry");
  assert.equal(h.session.obligations.get("close:leg_wsf")?.status, "timeout", "R03b timeout retained");
  probeMode = "absent";
  await h.run(emptyReport);
  assert.equal(h.calls.length, 2, "R03b confirmed-absent timeout is not resent");
  assert.ok(!h.desk.positions.some((r) => r.id === "leg_wsf"), "R03b confirmed flat drops row");
  assert.equal(h.session.obligations.all().length, 0, "R03b close timeout resolved");
}

// R11/R12/R13: disconnected, incomplete, stale or wrong-account destination
// snapshots can never confirm execution or clear an obligation.
{
  let probe: unknown = null;
  let firstAttempt = true;
  const h = makeFollowHarness({
    initialDesk: deskWithLegs([
      slaveLeg("leg_wsf", "wsf", ACCOUNT_IDS.wsf, "grp_follow_42", 742, 1.0, 3.0),
    ]),
    postOrder: async () => {
      if (firstAttempt) {
        firstAttempt = false;
        return failResult("timeout", "deadline");
      }
      return okResult();
    },
    probeBroker: async () => probe,
  });
  await h.run(reportWithLevels(1.1, 3.0));
  assert.equal(h.calls.length, 1, "R11 first timeout dispatched");
  const invalidProbes: Array<[string, unknown]> = [
    ["R11 disconnected", { connectionStatus: "disconnected" }],
    [
      "R12 missing arrays",
      destinationReport([], [], { openPositions: undefined, pendingOrders: undefined }),
    ],
    [
      "R13 stale",
      destinationReport([], [], { fetchedAt: new Date(NOW - 120_000).toISOString() }),
    ],
    ["R13 wrong account", destinationReport([], [], { login: "0000000" })],
  ];
  for (const [label, value] of invalidProbes) {
    probe = value;
    await h.run(reportWithLevels(1.1, 3.0));
    assert.equal(h.calls.length, 1, `${label} cannot confirm`);
    assert.equal(
      h.session.obligations.get("modify:leg_wsf")?.status,
      "timeout",
      `${label} preserves outstanding obligation`
    );
    assert.equal(row(h.desk, "leg_wsf").sl, 1.0, `${label} displayed protection unchanged`);
  }

  probe = destinationReport([
    { ticket: 742, symbol: "EURUSD", side: "buy", volume: 0.01, open_price: 1.08, stop_loss: 1.0, take_profit: 3.0, profit: 0, magic: 0, status: "open" },
  ]);
  await h.run(reportWithLevels(1.1, 3.0));
  assert.equal(h.calls.length, 2, "valid snapshot permits retry");
  assert.equal(row(h.desk, "leg_wsf").sl, 1.1, "valid retry confirms");
  assert.equal(h.session.obligations.all().length, 0, "valid snapshot resolves obligation");
}

// R19: recent but pre-dispatch destination evidence cannot resolve an
// outstanding modify or close obligation.
{
  // Modify path.
  let probe: unknown = null;
  let firstAttempt = true;
  const h = makeFollowHarness({
    initialDesk: deskWithLegs([
      slaveLeg("leg_wsf", "wsf", ACCOUNT_IDS.wsf, "grp_follow_42", 742, 1.0, 3.0),
    ]),
    postOrder: async () => {
      if (firstAttempt) {
        firstAttempt = false;
        return failResult("timeout", "deadline");
      }
      return okResult();
    },
    probeBroker: async () => probe,
  });
  await h.run(reportWithLevels(1.1, 3.0));
  assert.equal(h.calls.length, 1, "R19 modify timeout dispatched");
  probe = destinationReport(
    [
      { ticket: 742, symbol: "EURUSD", side: "buy", volume: 0.01, open_price: 1.08, stop_loss: 1.1, take_profit: 3.0, profit: 0, magic: 0, status: "open" },
    ],
    [],
    { fetchedAt: new Date(NOW - 1_000).toISOString() }
  );
  await h.run(reportWithLevels(1.1, 3.0));
  assert.equal(h.calls.length, 1, "R19 pre-dispatch modify evidence cannot confirm");
  assert.equal(row(h.desk, "leg_wsf").sl, 1.0, "R19 pre-dispatch evidence leaves protection unchanged");
  assert.equal(h.session.obligations.get("modify:leg_wsf")?.status, "timeout", "R19 modify obligation preserved");
  probe = destinationReport(
    [
      { ticket: 742, symbol: "EURUSD", side: "buy", volume: 0.01, open_price: 1.08, stop_loss: 1.1, take_profit: 3.0, profit: 0, magic: 0, status: "open" },
    ],
    [],
    { fetchedAt: new Date(NOW + 1).toISOString() }
  );
  await h.run(reportWithLevels(1.1, 3.0));
  assert.equal(h.calls.length, 1, "R19 post-dispatch evidence resolves without resend");
  assert.equal(row(h.desk, "leg_wsf").sl, 1.1, "R19 post-dispatch evidence confirms protection");
  assert.equal(h.session.obligations.all().length, 0, "R19 modify obligation resolved");
}
{
  // Close path.
  let probe: unknown = null;
  let firstAttempt = true;
  const h = makeFollowHarness({
    initialDesk: deskWithLegs([
      slaveLeg("leg_wsf", "wsf", ACCOUNT_IDS.wsf, "grp_follow_42", 742, 1.0, 3.0),
    ]),
    postOrder: async () => {
      if (firstAttempt) {
        firstAttempt = false;
        return failResult("timeout", "close deadline");
      }
      return okResult();
    },
    probeBroker: async () => probe,
  });
  const emptyReport = reportWithLevels(1.0, 3.0, true);
  await h.run(emptyReport);
  assert.equal(h.calls.length, 1, "R19 close timeout dispatched");
  probe = destinationReport([], [], {
    fetchedAt: new Date(NOW - 1_000).toISOString(),
  });
  await h.run(emptyReport);
  assert.equal(h.calls.length, 1, "R19 pre-dispatch close evidence cannot confirm");
  assert.ok(h.desk.positions.some((r) => r.id === "leg_wsf"), "R19 pre-dispatch close keeps row");
  assert.equal(h.session.obligations.get("close:leg_wsf")?.status, "timeout", "R19 close obligation preserved");
  probe = destinationReport([], [], {
    fetchedAt: new Date(NOW + 1).toISOString(),
  });
  await h.run(emptyReport);
  assert.equal(h.calls.length, 1, "R19 post-dispatch close evidence resolves without resend");
  assert.ok(!h.desk.positions.some((r) => r.id === "leg_wsf"), "R19 confirmed close drops row");
  assert.equal(h.session.obligations.all().length, 0, "R19 close obligation resolved");
}

// R14/R15/R16: a changed target during timeout stays outstanding until the
// destination confirms the latest value; displayed protection tracks the
// broker-observed value, never an unconfirmed target.
for (const [label, firstTarget, latestTarget] of [
  ["R14", 1.1, 1.2],
  ["R15", 3.5, 3.6],
] as const) {
  const isSl = label === "R14";
  const initial = isSl ? [1.0, 3.0] as const : [1.0, 3.0] as const;
  const firstLevels = isSl ? [firstTarget, 3.0] as const : [1.0, firstTarget] as const;
  const latestLevels = isSl ? [latestTarget, 3.0] as const : [1.0, latestTarget] as const;
  let observed = firstTarget;
  let attempt = 0;
  const h = makeFollowHarness({
    initialDesk: deskWithLegs([
      slaveLeg("leg_wsf", "wsf", ACCOUNT_IDS.wsf, "grp_follow_42", 742, initial[0], initial[1]),
    ]),
    postOrder: async () => {
      attempt += 1;
      return failResult("timeout", `${label} timeout ${attempt}`);
    },
    probeBroker: async () =>
      destinationReport([
        {
          ticket: 742,
          symbol: "EURUSD",
          side: "buy",
          volume: 0.01,
          open_price: 1.08,
          stop_loss: isSl ? observed : 1.0,
          take_profit: isSl ? 3.0 : observed,
          profit: 0,
          magic: 0,
          status: "open",
        },
      ]),
  });
  await h.run(reportWithLevels(firstLevels[0], firstLevels[1]));
  assert.equal(h.calls.length, 1, `${label} first request timed out`);
  assert.equal(
    h.session.obligations.get("modify:leg_wsf")?.status,
    "timeout",
    `${label} timeout outstanding`
  );

  // Master target moves while the first request is unresolved. The probe
  // confirms the old target only, so the latest target must remain outstanding.
  await h.run(reportWithLevels(latestLevels[0], latestLevels[1]));
  assert.equal(h.calls.length, 2, `${label} latest target dispatched after reconciliation`);
  const outstanding = h.session.obligations.get("modify:leg_wsf");
  assert.equal(outstanding?.status, "timeout", `${label} latest target still outstanding`);
  assert.equal(
    isSl ? outstanding?.desiredSl : outstanding?.desiredTp,
    latestTarget,
    `${label} obligation stores latest target`
  );
  assert.equal(
    isSl ? outstanding?.confirmedSl : outstanding?.confirmedTp,
    firstTarget,
    `${label} obligation stores observed broker value`
  );
  assert.equal(
    isSl ? row(h.desk, "leg_wsf").sl : row(h.desk, "leg_wsf").tp,
    firstTarget,
    `${label} displayed protection matches broker-observed value`
  );

  // Destination confirms the latest target: resolve without another dispatch.
  observed = latestTarget;
  await h.run(reportWithLevels(latestLevels[0], latestLevels[1]));
  assert.equal(h.calls.length, 2, `${label} confirmed latest target is not resent`);
  assert.equal(
    isSl ? row(h.desk, "leg_wsf").sl : row(h.desk, "leg_wsf").tp,
    latestTarget,
    `${label} displayed protection matches confirmed latest value`
  );
  assert.equal(h.session.obligations.all().length, 0, `${label} obligation resolved`);
}

// Rearm reconstruction stages modify obligations for lagging destination legs
// and preserves rejected/timeout records.
{
  const desk = deskWithLegs(
    [slaveLeg("leg_wsf", "wsf", ACCOUNT_IDS.wsf, "grp_follow_42", 742, 1.0, 3.0)],
    { sl: 1.1, tp: 3.0 }
  );
  const book = reconstructFollowSession(desk.positions).obligations;
  const rearmSession = reconstructFollowSession(desk.positions, book);
  const staged = rearmSession.obligations.get("modify:leg_wsf");
  assert.equal(staged?.status, "queued", "rearm stages lagging destination modify");
  assert.equal(staged?.desiredSl, 1.1, "rearm desired SL from master row");
  assert.equal(staged?.confirmedSl, 1.0, "rearm confirmed SL from slave row");
}

// R19: invalid dispatch timestamps must fail closed before a probe can confirm.
for (const invalid of [Number.NaN, 0, -1, Number.NEGATIVE_INFINITY, 1_700_000_000]) {
  const result = await reconcileFollowObligation(
    {
      kind: "close",
      broker: "wsf",
      ticket: 742,
      dispatchedAt: invalid,
    } as never,
    async () => destinationReport([])
  );
  assert.deepEqual(result, { status: "unavailable" }, `invalid dispatchedAt ${invalid}`);
}

// R20: incomplete/malformed destination evidence cannot confirm close or cancel.
{
  let probe: unknown = destinationReport([], [], {
    snapshotComplete: false,
    snapshotIssues: ["malformed_snapshot_rows"],
  });
  let firstAttempt = true;
  const closeHarness = makeFollowHarness({
    initialDesk: deskWithLegs([
      slaveLeg("leg_wsf", "wsf", ACCOUNT_IDS.wsf, "grp_follow_42", 742, 1.0, 3.0),
    ]),
    postOrder: async () => {
      if (firstAttempt) {
        firstAttempt = false;
        return failResult("timeout", "close deadline");
      }
      return okResult();
    },
    probeBroker: async () => probe,
  });
  const emptyReport = reportWithLevels(1.0, 3.0, true);
  await closeHarness.run(emptyReport);
  assert.equal(closeHarness.calls.length, 1, "R20 close timeout dispatched");
  await closeHarness.run(emptyReport);
  assert.equal(closeHarness.calls.length, 1, "R20 malformed close evidence cannot confirm");
  assert.ok(
    closeHarness.desk.positions.some((r) => r.id === "leg_wsf"),
    "R20 malformed close keeps row"
  );
  assert.equal(
    closeHarness.session.obligations.get("close:leg_wsf")?.status,
    "timeout",
    "R20 close obligation preserved"
  );

  const cancelHarness = makeFollowHarness({
    initialDesk: deskWithLegs([
      slaveLeg("leg_pending", "wsf", ACCOUNT_IDS.wsf, "grp_follow_42", 743, 1.0, 3.0, {
        pending: true,
        orderType: "buy_limit",
      }),
    ]),
    postOrder: async () => failResult("timeout", "cancel deadline"),
    probeBroker: async () => probe,
  });
  await cancelHarness.run(emptyReport);
  assert.equal(cancelHarness.calls.length, 1, "R20 cancel timeout dispatched");
  await cancelHarness.run(emptyReport);
  assert.equal(cancelHarness.calls.length, 1, "R20 malformed cancel evidence cannot confirm");
  assert.ok(
    cancelHarness.desk.positions.some((r) => r.id === "leg_pending"),
    "R20 malformed cancel keeps row"
  );
  assert.equal(
    cancelHarness.session.obligations.get("cancel:leg_pending")?.status,
    "timeout",
    "R20 cancel obligation preserved"
  );
  probe = null;
}

// R21: a timed-out request with a request id requires its matching result-file ACK.
{
  const ackAt = new Date(NOW + 1).toISOString();
  const withAck = (requestId: string, fetchedAt = ackAt) =>
    destinationReport([], [], {
      fetchedAt: new Date(NOW + 2_000).toISOString(),
      orderResult: {
        requestId,
        ok: true,
        stage: "close",
        reason: "flat",
        ticket: 742,
        position: 742,
        sl: null,
        tp: null,
        fetchedAt,
      },
    });
  const obligation = {
    kind: "close",
    broker: "wsf",
    ticket: 742,
    dispatchedAt: NOW,
    requestId: "req-1",
  } as never;
  assert.deepEqual(
    await reconcileFollowObligation(obligation, async () => withAck("req-1"), { nowMs: NOW }),
    { status: "confirmed", confirmedSl: null, confirmedTp: null },
    "R21 matching result ACK confirms"
  );
  assert.deepEqual(
    await reconcileFollowObligation(obligation, async () => withAck("other-request"), {
      nowMs: NOW,
    }),
    { status: "unavailable" },
    "R21 mismatched ACK cannot confirm"
  );
  assert.deepEqual(
    await reconcileFollowObligation(
      obligation,
      async () => withAck("req-1", new Date(NOW - 1).toISOString()),
      { nowMs: NOW }
    ),
    { status: "unavailable" },
    "R21 pre-dispatch ACK cannot confirm"
  );
  assert.deepEqual(
    await reconcileFollowObligation(obligation, async () => destinationReport([], []), {
      nowMs: NOW,
    }),
    { status: "unavailable" },
    "R21 missing ACK cannot confirm"
  );
  assert.deepEqual(
    await reconcileFollowObligation(
      obligation,
      async () => withAck("req-1", new Date(NOW + 5_000).toISOString()),
      { nowMs: NOW }
    ),
    { status: "unavailable" },
    "R21 future ACK cannot confirm"
  );
  const olderSnapshot = destinationReport([], [], {
    fetchedAt: new Date(NOW + 1_000).toISOString(),
    orderResult: {
      requestId: "req-1",
      ok: true,
      stage: "close",
      reason: "flat",
      ticket: 742,
      position: 742,
      sl: null,
      tp: null,
      fetchedAt: new Date(NOW + 9_000).toISOString(),
    },
  });
  assert.deepEqual(
    await reconcileFollowObligation(obligation, async () => olderSnapshot, {
      nowMs: NOW + 10_000,
    }),
    { status: "unavailable" },
    "R21 snapshot older than ACK cannot confirm"
  );

  const replacedAck = destinationReport([], [], {
    fetchedAt: new Date(NOW + 90_002).toISOString(),
    orderResult: {
      requestId: "req-other",
      ok: true,
      stage: "close",
      reason: "other",
      ticket: 999,
      position: 999,
      sl: null,
      tp: null,
      fetchedAt: new Date(NOW + 90_000).toISOString(),
    },
  });
  assert.deepEqual(
    await reconcileFollowObligation(obligation, async () => replacedAck, {
      nowMs: NOW + 89_000,
    }),
    { status: "unavailable" },
    "R21 replaced ACK waits for bounded fallback"
  );
  assert.deepEqual(
    await reconcileFollowObligation(obligation, async () => replacedAck, {
      nowMs: NOW + 90_003,
    }),
    { status: "confirmed", confirmedSl: null, confirmedTp: null },
    "R21 bounded fallback uses the later snapshot"
  );

  const filledCancel = await reconcileFollowObligation(
    {
      kind: "cancel",
      broker: "wsf",
      ticket: 742,
      dispatchedAt: NOW,
      requestId: null,
    } as never,
    async () =>
      destinationReport([
        {
          ticket: 742,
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
      ]),
    { nowMs: NOW }
  );
  assert.deepEqual(
    filledCancel,
    { status: "filled", confirmedSl: 1.0, confirmedTp: 3.0 },
    "R21 filled pending is not a confirmed cancel"
  );
}

// R22: a timed-out cancel that filled is converted to a close, not confirmed.
{
  let attempts = 0;
  const h = makeFollowHarness({
    initialDesk: deskWithLegs([
      slaveLeg("leg_pending", "wsf", ACCOUNT_IDS.wsf, "grp_follow_42", 743, 1.0, 3.0, {
        pending: true,
        orderType: "buy_limit",
      }),
    ]),
    postOrder: async () => {
      attempts += 1;
      if (attempts === 1) return failResult("timeout", "cancel deadline");
      return okResult();
    },
    probeBroker: async () =>
      destinationReport([
        {
          ticket: 743,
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
      ]),
  });
  const emptyReport = reportWithLevels(1.0, 3.0, true);
  await h.run(emptyReport);
  assert.equal(h.calls.length, 1, "R22 cancel timeout dispatched");
  await h.run(emptyReport);
  assert.equal(h.calls.length, 2, "R22 filled pending dispatches a close");
  assert.equal(h.calls[1]?.action, "close", "R22 conversion uses close action");
  assert.ok(!h.desk.positions.some((r) => r.id === "leg_pending"), "R22 filled row closed");
  assert.equal(h.session.obligations.all().length, 0, "R22 obligations resolved");
}

// R23: catch-up cancel records its dispatch time before the POST.
{
  let clock = NOW;
  const h = makeFollowHarness({
    initialDesk: deskWithLegs([
      slaveLeg("leg_pending", "wsf", ACCOUNT_IDS.wsf, "grp_follow_42", 743, 1.0, 3.0, {
        pending: true,
        orderType: "buy_limit",
      }),
    ]),
    postOrder: async (_broker, action) => {
      if (action === "cancel") {
        clock = NOW + 5_000;
        return failResult("timeout", "cancel deadline");
      }
      return okResult();
    },
    catchup: ["grp_follow_42"],
    now: () => clock,
  });
  await h.run(reportWithLevels(1.0, 3.0));
  const obligation = h.session.obligations.get("cancel:leg_pending");
  assert.equal(obligation?.dispatchedAt, NOW, "R23 dispatch timestamp captured before POST");
  assert.equal(obligation?.updatedAt, NOW + 5_000, "R23 result timestamp after POST");
}

console.log("test_desk_ftmo_follow_lifecycle ok");
