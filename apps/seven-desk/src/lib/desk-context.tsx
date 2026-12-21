"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import {
  applyQuoteMarks,
  flattenAllTargets,
  liveCloseAlreadyFlat,
  liveGroupPositions,
  pendingLiveSlaveEvents,
} from "@/lib/copy-engine";
import {
  applyFollowLevels,
  applyFollowTicketFill,
  applyLiveCopyResult,
  applyPositionModify,
  dropLiveDeskRow,
  flattenPosition,
  getDeskSnapshot,
  getFollowGeneration,
  getFollowSession,
  getPersistError,
  getServerDeskSnapshot,
  ingestBridgePendings as ingestBridgePendingsStore,
  ingestBridgePositions as ingestBridgePositionsStore,
  markFollowSlaveCatchup,
  markLiveCloseFailed,
  placeFollowMaster,
  placeLiveMaster,
  placeTrade as placeTradeStore,
  recordLiveHttpBlotter,
  rememberFtmoBridge as rememberFtmoBridgeStore,
  resetDemo as resetDemoStore,
  resolveGroup,
  selectAccount as selectAccountStore,
  setConnection as setConnectionStore,
  setAlphacapitalLiveCopy as setAlphacapitalLiveCopyStore,
  setFundednextLiveCopy as setFundednextLiveCopyStore,
  setFortradersLiveCopy as setFortradersLiveCopyStore,
  setFundingpipsLiveCopy as setFundingpipsLiveCopyStore,
  setNeomaaLiveCopy as setNeomaaLiveCopyStore,
  setFtmoFollowTerminal as setFtmoFollowTerminalStore,
  setFtmoLiveMaster as setFtmoLiveMasterStore,
  setFollowSession,
  setMaster as setMasterStore,
  setSymbolMap as setSymbolMapStore,
  setWsfLiveCopy as setWsfLiveCopyStore,
  takeFollowSlaveCatchup,
  subscribeDesk,
  updateAccount as updateAccountStore,
  updateCopy as updateCopyStore,
  patchDesk,
} from "@/lib/desk-store";
import type { BridgeOpenPosition, BridgePendingOrder } from "@/lib/bridge-orders";
import { uid } from "@/lib/ids";
import { runFtmoFollowPoll } from "@/lib/ftmo/follow-poll";
import { ACCOUNT_IDS } from "@/lib/seed";
import {
  alphaModifyBlocked,
  ftmoLiveMasterSymbolAllowed,
  liveUs30SlError,
  openSlTpSideError,
} from "@/lib/live-order/guards";
import {
  COPY_FANOUT_SKIP,
  liveCopySlTpError,
  liveOrderArmed,
  liveUs30SlError as followUs30SlError,
  masterLotsForGroup,
} from "@/lib/copy-fanout";
import { ALPHACAPITAL_LIVE_CONFIRM, ALPHACAPITAL_LIVE_PENDING } from "@/lib/alphacapital/types";
import { FUNDEDNEXT_LIVE_CONFIRM, FUNDEDNEXT_LIVE_PENDING } from "@/lib/fundednext/types";
import { FORTRADERS_LIVE_CONFIRM, FORTRADERS_LIVE_PENDING } from "@/lib/fortraders/types";
import { FUNDINGPIPS_LIVE_CONFIRM, FUNDINGPIPS_LIVE_PENDING } from "@/lib/fundingpips/types";
import { liveLotsForFirm, standardLotsForSymbol } from "@/lib/firms";
import { NEOMAA_LIVE_CONFIRM, NEOMAA_LIVE_PENDING } from "@/lib/neomaa/types";
import { FTMO_LIVE_CONFIRM, FTMO_LIVE_PENDING } from "@/lib/ftmo/types";
import { EA_ORDER_CLIENT_BUDGET_MS } from "@/lib/live-order/guards";
import type { LiveBroker, LiveOrderResult, LiveOrderType } from "@/lib/live-order/types";
import { WSF_LIVE_CONFIRM, WSF_LIVE_PENDING } from "@/lib/wsf/constants";
import { nudgeQuotes, quoteBySymbol } from "@/lib/quotes";
import type {
  ConnectionStatus,
  CopySettings,
  DeskState,
  MasterTradeInput,
  TradingAccount,
} from "@/lib/types";

type Hydration = "loading" | "ready" | "error";

interface DeskApi {
  hydration: Hydration;
  hydrateError: string | null;
  state: DeskState;
  busy: boolean;
  selectAccount: (id: string) => void;
  setMaster: (id: string) => void;
  updateAccount: (id: string, patch: Partial<TradingAccount>) => void;
  setConnection: (id: string, status: ConnectionStatus, reason?: string) => void;
  updateCopy: (slaveAccountId: string, patch: Partial<CopySettings>) => void;
  setSymbolMap: (slaveAccountId: string, masterSymbol: string, mapped: string) => void;
  placeTrade: (input: MasterTradeInput) => string | null;
  flatten: (positionId: string) => string | null;
  flattenAll: () => string | null;
  modifyPosition: (positionId: string, sl: number | null, tp: number | null) => string | null;
  actionError: string | null;
  resetDemo: () => void;
  setWsfLiveCopy: (enabled: boolean, confirm: string) => string | null;
  setFtmoLiveMaster: (enabled: boolean, confirm: string) => string | null;
  setFtmoFollowTerminal: (enabled: boolean, confirm: string) => string | null;
  setFundednextLiveCopy: (enabled: boolean, confirm: string) => string | null;
  setAlphacapitalLiveCopy: (enabled: boolean, confirm: string) => string | null;
  setFundingpipsLiveCopy: (enabled: boolean, confirm: string) => string | null;
  setNeomaaLiveCopy: (enabled: boolean, confirm: string) => string | null;
  setFortradersLiveCopy: (enabled: boolean, confirm: string) => string | null;
  ingestBridgePendings: (
    accountId: string,
    broker: LiveBroker,
    orders: BridgePendingOrder[]
  ) => void;
  ingestBridgePositions: (
    accountId: string,
    broker: LiveBroker,
    positions: BridgeOpenPosition[]
  ) => void;
  rememberFtmoBridge: (positions: BridgeOpenPosition[], pendings: BridgePendingOrder[]) => void;
  followFtmoTerminal: () => Promise<void>;
}

const DeskContext = createContext<DeskApi | null>(null);

function endpointFor(broker: LiveBroker, action: "open" | "close" | "modify"): string {
  if (broker === "wsf") return action === "close" ? "/api/wsf/order/close" : "/api/wsf/order";
  if (broker === "ftmo") return action === "close" ? "/api/ftmo/order/close" : "/api/ftmo/order";
  if (broker === "alphacapital") {
    return action === "close" ? "/api/alphacapital/order/close" : "/api/alphacapital/order";
  }
  if (broker === "fundingpips") {
    return action === "close" ? "/api/fundingpips/order/close" : "/api/fundingpips/order";
  }
  if (broker === "neomaa") {
    return action === "close" ? "/api/neomaa/order/close" : "/api/neomaa/order";
  }
  if (broker === "fortraders") {
    return action === "close" ? "/api/fortraders/order/close" : "/api/fortraders/order";
  }
  return action === "close" ? "/api/fundednext/order/close" : "/api/fundednext/order";
}

function confirmFor(broker: LiveBroker, refs: ConfirmRefs): string {
  if (broker === "wsf") return refs.wsf || WSF_LIVE_CONFIRM;
  if (broker === "ftmo") return refs.ftmo || FTMO_LIVE_CONFIRM;
  if (broker === "alphacapital") return refs.acg || ALPHACAPITAL_LIVE_CONFIRM;
  if (broker === "fundingpips") return refs.fpips || FUNDINGPIPS_LIVE_CONFIRM;
  if (broker === "neomaa") return refs.neo || NEOMAA_LIVE_CONFIRM;
  if (broker === "fortraders") return refs.ftt || FORTRADERS_LIVE_CONFIRM;
  return refs.fn || FUNDEDNEXT_LIVE_CONFIRM;
}

function brokerForPendingReason(reason: string | undefined): LiveBroker | null {
  if (reason === WSF_LIVE_PENDING) return "wsf";
  if (reason === FUNDEDNEXT_LIVE_PENDING) return "fundednext";
  if (reason === ALPHACAPITAL_LIVE_PENDING) return "alphacapital";
  if (reason === FUNDINGPIPS_LIVE_PENDING) return "fundingpips";
  if (reason === NEOMAA_LIVE_PENDING) return "neomaa";
  if (reason === FORTRADERS_LIVE_PENDING) return "fortraders";
  if (reason === ALPHACAPITAL_LIVE_PENDING) return null;
  return null;
}

function pendingReasonFor(broker: LiveBroker): string {
  if (broker === "wsf") return WSF_LIVE_PENDING;
  if (broker === "fundednext") return FUNDEDNEXT_LIVE_PENDING;
  if (broker === "fundingpips") return FUNDINGPIPS_LIVE_PENDING;
  if (broker === "neomaa") return NEOMAA_LIVE_PENDING;
  if (broker === "fortraders") return FORTRADERS_LIVE_PENDING;
  if (broker === "alphacapital") return ALPHACAPITAL_LIVE_PENDING;
  return FTMO_LIVE_PENDING;
}

function winePrefixFor(broker: LiveBroker): string {
  if (broker === "wsf") return ".mt5-wsf";
  if (broker === "ftmo") return ".mt5-ftmo";
  if (broker === "alphacapital") return ".mt5-alphacapital";
  if (broker === "fundingpips") return ".mt5-fundingpips";
  if (broker === "neomaa") return ".mt5-neomaa";
  if (broker === "fortraders") return ".mt5-fortraders";
  return ".mt5-fundednext";
}

type ConfirmRefs = {
  wsf: string;
  ftmo: string;
  fn: string;
  acg: string;
  fpips: string;
  neo: string;
  ftt: string;
};

async function closeFollowGroup(
  groupId: string,
  refs: ConfirmRefs,
  failures: string[]
): Promise<void> {
  const snapshot = getDeskSnapshot();
  const targets = snapshot.positions.filter(
    (row) => row.liveBroker && row.groupId === groupId
  );
  for (const row of targets) {
    if (!row.liveBroker || COPY_FANOUT_SKIP.has(row.liveBroker) || row.liveBroker === "ftmo") {
      dropLiveDeskRow(
        row.id,
        `follow · FTMO ticket ${row.liveOrder ?? "—"} · ${row.livePending ? "cancel" : "close"} local`,
        row.livePending ? "cancel" : "close"
      );
      continue;
    }
    const symbol =
      row.liveBroker === "wsf" && row.symbol === "EURUSD" ? "EURUSDc" : row.symbol;
    const payload = await postLiveOrder(row.liveBroker, row.livePending ? "cancel" : "close", {
      confirm: confirmFor(row.liveBroker, refs),
      symbol,
      side: row.side,
      ticket: row.liveOrder ?? null,
      orderType: row.orderType ?? (row.livePending ? (row.side === "sell" ? "sell_limit" : "buy_limit") : "market"),
    });
    const ms = payload.holdMs;
    const ticket = payload.order ?? payload.ticket ?? row.liveOrder;
    recordLiveHttpBlotter({
      accountId: row.accountId,
      role: "slave",
      symbol,
      side: row.side,
      lots: row.lots,
      price: row.entry,
      orderType: row.orderType,
      status: liveCloseAlreadyFlat(payload) ? "filled" : "error",
      reason: liveCloseAlreadyFlat(payload)
        ? `follow · FTMO ticket ${ticket ?? "—"} · HTTP ${row.livePending ? "cancel" : "close"} · ${ms ?? "—"}ms`
        : payload.reason || `${row.liveBroker} live close failed`,
      liveTicket: ticket ?? undefined,
      latencyMs: ms,
      httpAction: row.livePending ? "cancel" : "close",
      groupId: row.groupId,
    });
    if (liveCloseAlreadyFlat(payload)) {
      flattenPosition(row.id);
    } else {
      const reason = payload.reason || `${row.liveBroker} live close failed`;
      markLiveCloseFailed(row.id, `${reason} — desk row kept`);
      failures.push(`${row.liveBroker}: ${reason}`);
    }
  }
}

async function closeLiveGroup(
  positionId: string,
  refs: ConfirmRefs,
  failures: string[]
): Promise<void> {
  const snapshot = getDeskSnapshot();
  const targets = liveGroupPositions(snapshot, positionId);
  for (const row of targets) {
    if (!row.liveBroker) continue;
    const symbol =
      row.liveBroker === "wsf" && row.symbol === "EURUSD" ? "EURUSDc" : row.symbol;
    const payload = await postLiveOrder(row.liveBroker, row.livePending ? "cancel" : "close", {
      confirm: confirmFor(row.liveBroker, refs),
      symbol,
      side: row.side,
      ticket: row.liveOrder ?? null,
      orderType: row.orderType ?? (row.livePending ? (row.side === "sell" ? "sell_limit" : "buy_limit") : "market"),
    });
    const ms = payload.holdMs;
    const ticket = payload.order ?? payload.ticket ?? row.liveOrder;
    recordLiveHttpBlotter({
      accountId: row.accountId,
      role: "slave",
      symbol,
      side: row.side,
      lots: row.lots,
      price: row.entry,
      orderType: row.orderType,
      status: liveCloseAlreadyFlat(payload) ? "filled" : "error",
      reason: liveCloseAlreadyFlat(payload)
        ? `HTTP ${row.livePending ? "cancel" : "close"} · ticket ${ticket ?? "—"} · ${ms ?? "—"}ms`
        : payload.reason || `${row.liveBroker} live close failed`,
      liveTicket: ticket ?? undefined,
      latencyMs: ms,
      httpAction: row.livePending ? "cancel" : "close",
      groupId: row.groupId,
    });
    if (liveCloseAlreadyFlat(payload)) {
      flattenPosition(row.id);
    } else {
      const reason = payload.reason || `${row.liveBroker} live close failed`;
      markLiveCloseFailed(row.id, `${reason} — desk row kept`);
      failures.push(`${row.liveBroker}: ${reason}`);
    }
  }
}

async function postLiveOrder(
  broker: LiveBroker,
  action: "open" | "close" | "cancel" | "modify",
  input: {
    confirm: string;
    symbol: string;
    side: string;
    volume?: number;
    price?: number | null;
    sl?: number | null;
    tp?: number | null;
    ticket?: number | null;
    orderType?: LiveOrderType;
  }
): Promise<LiveOrderResult> {
  const started = Date.now();
  if (COPY_FANOUT_SKIP.has(broker)) {
    const blocked = alphaModifyBlocked(broker, action);
    return {
      ok: false,
      source: "seven-desk",
      endpoint: endpointFor(broker, action === "modify" ? "modify" : "open"),
      requestId: "",
      stage: blocked?.stage ?? "skip",
      reason: blocked?.reason ?? "alpha capital is fetch-only — not copied",
      login: null,
      server: null,
      winePrefix: winePrefixFor(broker),
      holdMs: 0,
    };
  }
  const endpoint = endpointFor(
    broker,
    action === "open" || action === "cancel" || action === "modify" ? "open" : "close"
  );
  const volume = liveLotsForFirm(broker, input.volume, standardLotsForSymbol(input.symbol));
  const orderType = input.orderType ?? "market";
  try {
    const response = await fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      cache: "no-store",
      signal: AbortSignal.timeout(EA_ORDER_CLIENT_BUDGET_MS),
      body: JSON.stringify({
        live: true,
        confirm: input.confirm,
        action,
        order_type: action === "open" ? orderType : undefined,
        symbol: input.symbol,
        side: input.side,
        volume: action === "open" ? volume : undefined,
        volume_confirm: action === "open" && volume > 0.01 + 1e-8,
        volume_min: action === "open" && volume <= 0.01 + 1e-8,
        price: action === "open" ? input.price ?? undefined : undefined,
        sl: action === "modify" ? input.sl ?? 0 : input.sl ?? undefined,
        tp: action === "modify" ? input.tp ?? 0 : input.tp ?? undefined,
        ticket: input.ticket ?? undefined,
      }),
    });
    const payload = (await response.json()) as LiveOrderResult;
    return { ...payload, holdMs: payload.holdMs ?? Date.now() - started };
  } catch (caught) {
    const timedOut =
      caught instanceof Error && (caught.name === "TimeoutError" || caught.name === "AbortError");
    return {
      ok: false,
      source: "seven-desk",
      endpoint,
      requestId: "",
      stage: timedOut ? "timeout" : action,
      reason: timedOut
        ? "client deadline — live order route returned no JSON"
        : caught instanceof Error
          ? caught.message
          : `${broker} ${action} failed`,
      login: null,
      server: null,
      winePrefix: winePrefixFor(broker),
      holdMs: Date.now() - started,
    };
  }
}

export function DeskProvider({ children }: { children: React.ReactNode }) {
  const state = useSyncExternalStore(
    subscribeDesk,
    getDeskSnapshot,
    getServerDeskSnapshot
  );
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const timers = useRef<number[]>([]);
  const wsfConfirm = useRef("");
  const ftmoConfirm = useRef("");
  const fnConfirm = useRef("");
  const acgConfirm = useRef("");
  const fpipsConfirm = useRef("");
  const neoConfirm = useRef("");
  const fttConfirm = useRef("");

  useEffect(() => {
    const tick = window.setInterval(() => {
      patchDesk((current) =>
        applyQuoteMarks({
          ...current,
          quotes: nudgeQuotes(current.quotes),
        })
      );
    }, 2200);
    return () => window.clearInterval(tick);
  }, []);

  useEffect(() => {
    const pending = timers.current;
    return () => pending.forEach((id) => window.clearTimeout(id));
  }, []);

  const selectAccount = useCallback((id: string) => {
    selectAccountStore(id);
  }, []);

  const setMaster = useCallback((id: string) => {
    const account = getDeskSnapshot().accounts.find((row) => row.id === id);
    if (!account || account.firmId !== "ftmo") {
      ftmoConfirm.current = "";
      setFtmoLiveMasterStore(false);
      setFtmoFollowTerminalStore(false);
    }
    setMasterStore(id);
  }, []);

  const updateAccount = useCallback(
    (id: string, accountPatch: Partial<TradingAccount>) => {
      updateAccountStore(id, accountPatch);
    },
    []
  );

  const setConnection = useCallback(
    (id: string, status: ConnectionStatus, reason?: string) => {
      setConnectionStore(id, status, reason);
    },
    []
  );

  const updateCopy = useCallback(
    (slaveAccountId: string, copyPatch: Partial<CopySettings>) => {
      updateCopyStore(slaveAccountId, copyPatch);
    },
    []
  );

  const setSymbolMap = useCallback(
    (slaveAccountId: string, masterSymbol: string, mapped: string) => {
      setSymbolMapStore(slaveAccountId, masterSymbol, mapped);
    },
    []
  );

  const setWsfLiveCopy = useCallback((enabled: boolean, confirm: string) => {
    if (enabled && confirm !== WSF_LIVE_CONFIRM) {
      return `Type ${WSF_LIVE_CONFIRM} to arm WSF live copy.`;
    }
    wsfConfirm.current = enabled ? confirm : "";
    setWsfLiveCopyStore(enabled);
    return null;
  }, []);

  const setFtmoLiveMaster = useCallback((enabled: boolean, confirm: string) => {
    if (enabled && confirm !== FTMO_LIVE_CONFIRM) {
      return `Type ${FTMO_LIVE_CONFIRM} to arm FTMO live master.`;
    }
    const master = getDeskSnapshot().accounts.find((row) => row.id === getDeskSnapshot().masterId);
    if (enabled && master?.firmId !== "ftmo") {
      return "Make FTMO the master before arming live master.";
    }
    ftmoConfirm.current = enabled ? confirm : "";
    setFtmoLiveMasterStore(enabled);
    return null;
  }, []);

  const setFtmoFollowTerminal = useCallback((enabled: boolean, confirm: string) => {
    if (enabled && confirm !== FTMO_LIVE_CONFIRM) {
      return `Type ${FTMO_LIVE_CONFIRM} to arm FTMO terminal follow.`;
    }
    const master = getDeskSnapshot().accounts.find((row) => row.id === getDeskSnapshot().masterId);
    if (enabled && master?.firmId !== "ftmo") {
      return "Make FTMO the master before arming terminal follow.";
    }
    ftmoConfirm.current = enabled ? confirm || ftmoConfirm.current : ftmoConfirm.current;
    setFtmoFollowTerminalStore(enabled);
    return null;
  }, []);

  const setFundednextLiveCopy = useCallback((enabled: boolean, confirm: string) => {
    if (enabled && confirm !== FUNDEDNEXT_LIVE_CONFIRM) {
      return `Type ${FUNDEDNEXT_LIVE_CONFIRM} to arm FundedNext live copy.`;
    }
    fnConfirm.current = enabled ? confirm : "";
    setFundednextLiveCopyStore(enabled);
    return null;
  }, []);

  const setAlphacapitalLiveCopy = useCallback((enabled: boolean, confirm: string) => {
    if (enabled && confirm !== ALPHACAPITAL_LIVE_CONFIRM) {
      return `Type ${ALPHACAPITAL_LIVE_CONFIRM} to arm Alpha Capital live copy.`;
    }
    acgConfirm.current = enabled ? confirm : "";
    setAlphacapitalLiveCopyStore(enabled);
    return null;
  }, []);

  const setFundingpipsLiveCopy = useCallback((enabled: boolean, confirm: string) => {
    if (enabled && confirm !== FUNDINGPIPS_LIVE_CONFIRM) {
      return `Type ${FUNDINGPIPS_LIVE_CONFIRM} to arm FundingPips live copy.`;
    }
    fpipsConfirm.current = enabled ? confirm : "";
    setFundingpipsLiveCopyStore(enabled);
    return null;
  }, []);

  const setNeomaaLiveCopy = useCallback((enabled: boolean, confirm: string) => {
    if (enabled && confirm !== NEOMAA_LIVE_CONFIRM) {
      return `Type ${NEOMAA_LIVE_CONFIRM} to arm Neomaa live copy.`;
    }
    neoConfirm.current = enabled ? confirm : "";
    setNeomaaLiveCopyStore(enabled);
    return null;
  }, []);

  const ingestBridgePendings = useCallback(
    (accountId: string, broker: LiveBroker, orders: BridgePendingOrder[]) => {
      ingestBridgePendingsStore(accountId, broker, orders);
    },
    []
  );

  const ingestBridgePositions = useCallback(
    (accountId: string, broker: LiveBroker, positions: BridgeOpenPosition[]) => {
      ingestBridgePositionsStore(accountId, broker, positions);
    },
    []
  );

  const rememberFtmoBridge = useCallback(
    (positions: BridgeOpenPosition[], pendings: BridgePendingOrder[]) => {
      rememberFtmoBridgeStore(positions, pendings);
    },
    []
  );

  const setFortradersLiveCopy = useCallback((enabled: boolean, confirm: string) => {
    if (enabled && confirm !== FORTRADERS_LIVE_CONFIRM) {
      return `Type ${FORTRADERS_LIVE_CONFIRM} to arm Fortraders live copy.`;
    }
    fttConfirm.current = enabled ? confirm : "";
    setFortradersLiveCopyStore(enabled);
    return null;
  }, []);

  const fanOutLiveSlaves = useCallback(async (groupId: string) => {
    const refs = {
      wsf: wsfConfirm.current,
      ftmo: ftmoConfirm.current,
      fn: fnConfirm.current,
      acg: acgConfirm.current,
      fpips: fpipsConfirm.current,
      neo: neoConfirm.current,
      ftt: fttConfirm.current,
    };
    const snapshot = getDeskSnapshot();
    const masterLots = masterLotsForGroup(snapshot, groupId);
    const pending = pendingLiveSlaveEvents(snapshot, groupId);
    await Promise.all(
      pending.map(async (event) => {
        const broker = brokerForPendingReason(event.reason);
        if (!broker || COPY_FANOUT_SKIP.has(broker)) return;
        const symbol =
          broker === "wsf" && event.symbol === "EURUSD" ? "EURUSDc" : event.symbol;
        try {
          const payload = await postLiveOrder(broker, "open", {
            confirm: confirmFor(broker, refs),
            symbol,
            side: event.side,
            volume: liveLotsForFirm(broker, masterLots),
            price: event.requestedPrice,
            sl: event.sl,
            tp: event.tp,
            orderType: event.orderType ?? "market",
          });
          applyLiveCopyResult(event.id, payload, broker);
        } catch (caught) {
          applyLiveCopyResult(
            event.id,
            {
              ok: false,
              source: "seven-desk",
              endpoint: endpointFor(broker, "open"),
              requestId: "",
              stage: "copy",
              reason: caught instanceof Error ? caught.message : `${broker} live copy failed`,
              login: null,
              server: null,
              winePrefix: winePrefixFor(broker),
            },
            broker
          );
        }
      })
    );
  }, []);

  const followFtmoTerminal = useCallback(
    async () => {
      await runFtmoFollowPoll({
        fetchReport: async () => {
          const response = await fetch("/api/ftmo/probe?poll=1", { cache: "no-store" });
          if (!response.ok) throw new Error(`FTMO probe failed (${response.status})`);
          return response.json();
        },
        isArmed: () => getDeskSnapshot().ftmoFollowTerminal,
        getGeneration: getFollowGeneration,
        getDesk: getDeskSnapshot,
        getSession: getFollowSession,
        applyPlan: (plan) => {
          rememberFtmoBridgeStore(plan.positions, plan.pendings);
          ingestBridgePendingsStore(ACCOUNT_IDS.ftmo, "ftmo", plan.pendings);
          ingestBridgePositionsStore(ACCOUNT_IDS.ftmo, "ftmo", plan.positions);
          setFollowSession(plan.diff.next);
        },
        executeActions: async (plan, isStillArmed) => {
          const positions = plan.positions;
          const pendings = plan.pendings;
          const diff = plan.diff;
          const refs = {
            wsf: wsfConfirm.current,
            ftmo: ftmoConfirm.current,
            fn: fnConfirm.current,
            acg: acgConfirm.current,
            fpips: fpipsConfirm.current,
            neo: neoConfirm.current,
            ftt: fttConfirm.current,
          };
          const catchup = takeFollowSlaveCatchup();
          const snapshot = getDeskSnapshot();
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
          const us30Err = followUs30SlError(action.symbol, action.sl, true);
          placeFollowMaster({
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
            const ftmo = getDeskSnapshot().accounts.find((row) => row.firmId === "ftmo");
            recordLiveHttpBlotter({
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
          resolveGroup(groupId);
          await fanOutLiveSlaves(groupId);
          continue;
        }
        if (action.kind === "fill") {
          applyFollowTicketFill({
            pendingTicket: action.pendingTicket,
            positionTicket: action.positionTicket,
            groupId: action.groupId,
            position: positions.find((row) => row.ticket === action.positionTicket),
          });
          markFollowSlaveCatchup(action.groupId);
          continue;
        }
        if (action.kind === "close" || action.kind === "cancel") {
          const failures: string[] = [];
          await closeFollowGroup(action.groupId, refs, failures);
          if (failures.length) setActionError(failures.join(" · "));
          continue;
        }
        if (action.kind === "modify") {
          applyFollowLevels(action.groupId, action.sl, action.tp);
          const legs = getDeskSnapshot().positions.filter(
            (row) =>
              row.groupId === action.groupId &&
              row.liveBroker &&
              row.liveBroker !== "ftmo" &&
              !COPY_FANOUT_SKIP.has(row.liveBroker)
          );
          for (const row of legs) {
            if (!row.liveBroker) continue;
            const symbol =
              row.liveBroker === "wsf" && row.symbol === "EURUSD" ? "EURUSDc" : row.symbol;
            const payload = await postLiveOrder(row.liveBroker, "modify", {
              confirm: confirmFor(row.liveBroker, refs),
              symbol,
              side: row.side,
              sl: action.sl,
              tp: action.tp,
              ticket: row.liveOrder ?? null,
              orderType: "market",
            });
            const ms = payload.holdMs;
            const ticket = payload.ticket ?? payload.position ?? row.liveOrder;
            recordLiveHttpBlotter({
              accountId: row.accountId,
              role: "slave",
              symbol,
              side: row.side,
              lots: row.lots,
              price: row.entry,
              orderType: row.orderType,
              status: payload.ok ? "filled" : "error",
              reason: payload.ok
                ? `follow · FTMO ticket ${action.ticket} · HTTP modify · ticket ${ticket ?? "—"} · ${ms ?? "—"}ms`
                : `follow · FTMO ticket ${action.ticket} · ${payload.reason || `${row.liveBroker} modify failed`}`,
              liveTicket: ticket ?? undefined,
              latencyMs: ms,
              httpAction: "modify",
              groupId: action.groupId,
            });
            if (payload.ok) applyPositionModify(row.id, action.sl, action.tp);
          }
        }
      }
      for (const groupId of catchup) {
        if (!isStillArmed()) return;
        const pendingSlaves = getDeskSnapshot().positions.filter(
          (row) =>
            row.groupId === groupId &&
            row.liveBroker &&
            row.liveBroker !== "ftmo" &&
            !COPY_FANOUT_SKIP.has(row.liveBroker) &&
            row.livePending
        );
        for (const row of pendingSlaves) {
          if (!isStillArmed()) return;
          if (!row.liveBroker) continue;
          // Const keeps the LiveBroker narrowing across await (next build typecheck).
          const broker = row.liveBroker;
          const symbol =
            broker === "wsf" && row.symbol === "EURUSD" ? "EURUSDc" : row.symbol;
          const cancelled = await postLiveOrder(broker, "cancel", {
            confirm: confirmFor(broker, refs),
            symbol,
            side: row.side,
            ticket: row.liveOrder ?? null,
            orderType: row.orderType ?? (row.side === "sell" ? "sell_limit" : "buy_limit"),
          });
          recordLiveHttpBlotter({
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
            markLiveCloseFailed(row.id, `${cancelled.reason || "cancel failed"} — desk row kept`);
            continue;
          }
          flattenPosition(row.id);
          const eventId = uid("blt");
          patchDesk((current) => ({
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
                reason: pendingReasonFor(broker),
                createdAt: Date.now(),
                updatedAt: Date.now(),
              },
              ...current.blotter,
            ].slice(0, 200),
          }));
          const opened = await postLiveOrder(broker, "open", {
            confirm: confirmFor(broker, refs),
            symbol,
            side: row.side,
            volume: row.lots,
            sl: row.sl,
            tp: row.tp,
            orderType: "market",
          });
          applyLiveCopyResult(eventId, opened, broker);
        }
      }
        },
      });
    },
    [fanOutLiveSlaves]
  );

  const placeTrade = useCallback((input: MasterTradeInput) => {
    const snapshot = getDeskSnapshot();
    const master = snapshot.accounts.find((row) => row.id === snapshot.masterId);
    const copyErr = liveCopySlTpError(snapshot);
    if (copyErr) return copyErr;
    const slErr = liveUs30SlError(input.symbol, input.sl, liveOrderArmed(snapshot));
    if (slErr) return slErr;
    const quote = quoteBySymbol(snapshot.quotes, input.symbol);
    const refPrice =
      input.price != null && input.price > 0
        ? input.price
        : quote
          ? input.side === "buy"
            ? quote.ask
            : quote.bid
          : null;
    const sideErr = openSlTpSideError(
      input.side === "sell" ? "SELL" : "BUY",
      input.sl,
      input.tp,
      refPrice,
      input.orderType ?? "market"
    );
    if (sideErr) return sideErr.reason;
    if (snapshot.ftmoLiveMaster) {
      if (master?.firmId !== "ftmo") {
        return "FTMO live master is armed but FTMO is not the master.";
      }
      if (!ftmoLiveMasterSymbolAllowed(input.symbol)) {
        return "FTMO live master is EURUSD, US30, NAS100, or gold.";
      }
      const liveSymbol = input.symbol === "EURUSDc" ? "EURUSD" : input.symbol;
      setBusy(true);
      const handle = window.setTimeout(() => {
        void (async () => {
          try {
            const liveInput: MasterTradeInput = {
              ...input,
              symbol: liveSymbol,
              lots: liveLotsForFirm("ftmo", input.lots),
              orderType: input.orderType ?? "market",
            };
            const payload = await postLiveOrder("ftmo", "open", {
              confirm: ftmoConfirm.current || FTMO_LIVE_CONFIRM,
              symbol: liveSymbol,
              side: liveInput.side,
              volume: liveInput.lots,
              price: liveInput.price,
              sl: liveInput.sl,
              tp: liveInput.tp,
              orderType: liveInput.orderType,
            });
            const placed = placeLiveMaster(liveInput, payload, "ftmo");
            if (placed.groupId && !placed.error) {
              resolveGroup(placed.groupId);
              await fanOutLiveSlaves(placed.groupId);
            }
          } finally {
            setBusy(false);
          }
        })();
      }, 160);
      timers.current.push(handle);
      return null;
    }

    const result = placeTradeStore(input);
    if (result.groupId && !result.error) {
      setBusy(true);
      const handle = window.setTimeout(() => {
        void (async () => {
          resolveGroup(result.groupId!);
          await fanOutLiveSlaves(result.groupId!);
          setBusy(false);
        })();
      }, 160);
      timers.current.push(handle);
    }
    return result.error;
  }, [fanOutLiveSlaves]);

  const modifyPosition = useCallback((positionId: string, sl: number | null, tp: number | null) => {
    const snapshot = getDeskSnapshot();
    const position = snapshot.positions.find((row) => row.id === positionId);
    if (!position) return "Position already closed.";
    const broker = position.liveBroker;
    if (!broker) {
      applyPositionModify(positionId, sl, tp);
      return null;
    }
    const refs = {
      wsf: wsfConfirm.current,
      ftmo: ftmoConfirm.current,
      fn: fnConfirm.current,
      acg: acgConfirm.current,
      fpips: fpipsConfirm.current,
      neo: neoConfirm.current,
      ftt: fttConfirm.current,
    };
    setActionError(null);
    setBusy(true);
    void (async () => {
      const symbol =
        broker === "wsf" && position.symbol === "EURUSD" ? "EURUSDc" : position.symbol;
      try {
        const payload = await postLiveOrder(broker, "modify", {
          confirm: confirmFor(broker, refs),
          symbol,
          side: position.side,
          sl,
          tp,
          ticket: position.liveOrder ?? null,
          orderType: "market",
        });
        const ms = payload.holdMs;
        const ticket = payload.ticket ?? payload.position ?? position.liveOrder;
        recordLiveHttpBlotter({
          accountId: position.accountId,
          role: "slave",
          symbol,
          side: position.side,
          lots: position.lots,
          price: position.entry,
          orderType: position.orderType,
          status: payload.ok ? "filled" : "error",
          reason: payload.ok
            ? `HTTP modify · ticket ${ticket ?? "—"} · SL ${sl ?? 0} · TP ${tp ?? 0} · ${ms ?? "—"}ms`
            : payload.reason || `${broker} modify failed`,
          liveTicket: ticket ?? undefined,
          latencyMs: ms,
          httpAction: "modify",
          groupId: position.groupId,
        });
        if (payload.ok) {
          applyPositionModify(positionId, sl, tp);
          setActionError(null);
        } else {
          setActionError(payload.reason || `${broker} modify failed`);
        }
      } catch (caught) {
        setActionError(caught instanceof Error ? caught.message : "modify failed");
      } finally {
        setBusy(false);
      }
    })();
    return null;
  }, []);

  const flatten = useCallback((positionId: string) => {
    const snapshot = getDeskSnapshot();
    const position = snapshot.positions.find((row) => row.id === positionId);
    if (!position) return "Position already closed.";
    if (!position.liveBroker) {
      setActionError(null);
      return flattenPosition(positionId);
    }
    const refs = {
      wsf: wsfConfirm.current,
      ftmo: ftmoConfirm.current,
      fn: fnConfirm.current,
      acg: acgConfirm.current,
      fpips: fpipsConfirm.current,
      neo: neoConfirm.current,
      ftt: fttConfirm.current,
    };
    setActionError(null);
    setBusy(true);
    void (async () => {
      const failures: string[] = [];
      try {
        await closeLiveGroup(positionId, refs, failures);
      } finally {
        setActionError(failures.length ? failures.join(" · ") : null);
        setBusy(false);
      }
    })();
    return null;
  }, []);

  const flattenAll = useCallback(() => {
    const snapshot = getDeskSnapshot();
    const { liveRepIds, paperIds } = flattenAllTargets(snapshot);
    if (liveRepIds.length === 0 && paperIds.length === 0) {
      return "No open positions.";
    }
    const refs = {
      wsf: wsfConfirm.current,
      ftmo: ftmoConfirm.current,
      fn: fnConfirm.current,
      acg: acgConfirm.current,
      fpips: fpipsConfirm.current,
      neo: neoConfirm.current,
      ftt: fttConfirm.current,
    };
    setActionError(null);
    if (liveRepIds.length === 0) {
      for (const id of paperIds) flattenPosition(id);
      return null;
    }
    setBusy(true);
    void (async () => {
      const failures: string[] = [];
      try {
        for (const id of liveRepIds) {
          const still = getDeskSnapshot().positions.some((row) => row.id === id);
          if (!still) continue;
          await closeLiveGroup(id, refs, failures);
        }
        for (const row of getDeskSnapshot().positions) {
          if (!row.liveBroker) flattenPosition(row.id);
        }
      } finally {
        setActionError(failures.length ? failures.join(" · ") : null);
        setBusy(false);
      }
    })();
    return null;
  }, []);

  const resetDemo = useCallback(() => {
    timers.current.forEach((id) => window.clearTimeout(id));
    timers.current = [];
    setBusy(false);
    setActionError(null);
    wsfConfirm.current = "";
    ftmoConfirm.current = "";
    fnConfirm.current = "";
    acgConfirm.current = "";
    fpipsConfirm.current = "";
    neoConfirm.current = "";
    fttConfirm.current = "";
    setWsfLiveCopyStore(false);
    setFtmoLiveMasterStore(false);
    setFtmoFollowTerminalStore(false);
    setFundednextLiveCopyStore(false);
    setAlphacapitalLiveCopyStore(false);
    setFundingpipsLiveCopyStore(false);
    setNeomaaLiveCopyStore(false);
    setFortradersLiveCopyStore(false);
    resetDemoStore();
  }, []);

  const persistError = getPersistError();
  const api = useMemo<DeskApi>(
    () => ({
      hydration: persistError ? "error" : "ready",
      hydrateError: persistError,
      state,
      busy,
      actionError,
      selectAccount,
      setMaster,
      updateAccount,
      setConnection,
      updateCopy,
      setSymbolMap,
      placeTrade,
      flatten,
      flattenAll,
      modifyPosition,
      resetDemo,
      setWsfLiveCopy,
      setFtmoLiveMaster,
      setFtmoFollowTerminal,
      setFundednextLiveCopy,
      setAlphacapitalLiveCopy,
      setFundingpipsLiveCopy,
      setNeomaaLiveCopy,
      setFortradersLiveCopy,
      ingestBridgePendings,
      ingestBridgePositions,
      rememberFtmoBridge,
      followFtmoTerminal,
    }),
    [
      persistError,
      state,
      busy,
      actionError,
      selectAccount,
      setMaster,
      updateAccount,
      setConnection,
      updateCopy,
      setSymbolMap,
      placeTrade,
      flatten,
      flattenAll,
      modifyPosition,
      resetDemo,
      setWsfLiveCopy,
      setFtmoLiveMaster,
      setFtmoFollowTerminal,
      setFundednextLiveCopy,
      setAlphacapitalLiveCopy,
      setFundingpipsLiveCopy,
      setNeomaaLiveCopy,
      setFortradersLiveCopy,
      ingestBridgePendings,
      ingestBridgePositions,
      rememberFtmoBridge,
      followFtmoTerminal,
    ]
  );

  return <DeskContext.Provider value={api}>{children}</DeskContext.Provider>;
}

export function useDesk(): DeskApi {
  const value = useContext(DeskContext);
  if (!value) throw new Error("useDesk must be used inside DeskProvider");
  return value;
}
