/** Pure live-order helpers. Safe to unit-test without Wine. */

import type {
  LiveBroker,
  LiveOrderAction,
  LiveOrderInput,
  LiveOrderResult,
  LiveOrderType,
} from "./types";

/** Conservative FX/index min used when the body omits volume. */
export const MIN_LIVE_LOT = 0.01;
/**
 * Hard refuse above this even with volume_confirm. Broker SYMBOL_VOLUME_MAX
 * is the second cap inside the one-shot. 4.0 US30 lots is inside this bound.
 */
export const LIVE_ORDER_VOLUME_HARD_MAX = 10;

/** Broker names tried by SymbolSelect, requested name first at runtime. */
export const US30_SELECT_VARIANTS = [
  "US30",
  "US30.cash",
  "US30.Cash",
  "US30c",
  "US30.c",
  "US30.m",
  "US30m",
  "US30.r",
  "DJ30",
  "DJ30.c",
  "DJ30c",
  "DJ30.cash",
  "DJI30",
  "WS30",
] as const;

/** WSF 149736 @ WSFmarkets-Server Market Watch name is DJ30.c (host evidence). */
export const WSF_US30_PREFERRED = "DJ30.c";

export const GOLD_SELECT_VARIANTS = [
  "XAUUSD",
  "XAUUSDc",
  "GOLD",
  "XAUUSD.r",
  "XAUUSDm",
  "XAUUSD.pro",
] as const;

export const NAS100_SELECT_VARIANTS = [
  "NAS100",
  "NAS100.cash",
  "NAS100.Cash",
  "NAS100c",
  "NAS100.c",
  "USTEC",
  "USTEC.c",
  "US100",
  "US100.cash",
  "NDX100",
  "NASDAQ",
] as const;

export function normalizeSymbolKey(symbol: string): string {
  return symbol.toUpperCase().replace(/[^A-Z0-9]/g, "");
}

const US30_KEYS = new Set(US30_SELECT_VARIANTS.map((name) => normalizeSymbolKey(name)));
const GOLD_KEYS = new Set(GOLD_SELECT_VARIANTS.map((name) => normalizeSymbolKey(name)));
const NAS100_KEYS = new Set(NAS100_SELECT_VARIANTS.map((name) => normalizeSymbolKey(name)));

export function isUs30Family(symbol: string): boolean {
  return US30_KEYS.has(normalizeSymbolKey(symbol));
}

export function isGoldFamily(symbol: string): boolean {
  return GOLD_KEYS.has(normalizeSymbolKey(symbol));
}

export function isNas100Family(symbol: string): boolean {
  return NAS100_KEYS.has(normalizeSymbolKey(symbol));
}

export function isLiveIndexFamily(symbol: string): boolean {
  return isUs30Family(symbol) || isNas100Family(symbol);
}

/** SymbolSelect try-list. WSF tries DJ30.c first; other books keep the shared order. */
export function us30SelectVariantsForFirm(firmId: string): readonly string[] {
  if (firmId !== "wsf") return US30_SELECT_VARIANTS;
  return [
    WSF_US30_PREFERRED,
    ...US30_SELECT_VARIANTS.filter((name) => name !== WSF_US30_PREFERRED),
  ];
}

export function isPendingOrderType(orderType: string | null | undefined): boolean {
  return (
    orderType === "buy_limit" ||
    orderType === "sell_limit" ||
    orderType === "buy_stop" ||
    orderType === "sell_stop"
  );
}

export function isBuyPending(orderType: string | null | undefined): boolean {
  return orderType === "buy_limit" || orderType === "buy_stop";
}

export function isSellPending(orderType: string | null | undefined): boolean {
  return orderType === "sell_limit" || orderType === "sell_stop";
}

export function ftmoLiveMasterSymbolAllowed(symbol: string): boolean {
  return (
    symbol === "EURUSD" ||
    symbol === "EURUSDc" ||
    isUs30Family(symbol) ||
    isNas100Family(symbol) ||
    isGoldFamily(symbol)
  );
}

export function liveUs30SlError(
  symbol: string,
  sl: number | null | undefined,
  live: boolean
): string | null {
  if (!live || !isLiveIndexFamily(symbol)) return null;
  if (sl == null || !Number.isFinite(sl) || sl <= 0) {
    return isNas100Family(symbol) ? "live NAS100 requires sl > 0" : "live US30 requires sl > 0";
  }
  return null;
}

/** Wrong-side SL/TP on an open (market or pending). 0 / null means omitted. */
export function openSlTpSideError(
  side: "BUY" | "SELL" | "buy" | "sell",
  sl: number | null,
  tp: number | null,
  refPrice: number | null,
  orderLabel: string
): { stage: "sl" | "tp"; reason: string } | null {
  const buy = side === "BUY" || side === "buy";
  const slSet = sl != null && sl > 0;
  const tpSet = tp != null && tp > 0;
  if (refPrice != null && refPrice > 0) {
    if (buy) {
      if (slSet && sl >= refPrice) {
        return { stage: "sl", reason: `${orderLabel} requires sl < price` };
      }
      if (tpSet && tp <= refPrice) {
        return { stage: "tp", reason: `${orderLabel} requires tp > price` };
      }
    } else {
      if (slSet && sl <= refPrice) {
        return { stage: "sl", reason: `${orderLabel} requires sl > price` };
      }
      if (tpSet && tp >= refPrice) {
        return { stage: "tp", reason: `${orderLabel} requires tp < price` };
      }
    }
    return null;
  }
  if (slSet && tpSet) {
    if (buy && sl >= tp) {
      return { stage: "tp", reason: "buy requires sl < tp" };
    }
    if (!buy && sl <= tp) {
      return { stage: "tp", reason: "sell requires sl > tp" };
    }
  }
  return null;
}

export function pendingKind(orderType: string | null | undefined): "limit" | "stop" | null {
  if (orderType === "buy_limit" || orderType === "sell_limit") return "limit";
  if (orderType === "buy_stop" || orderType === "sell_stop") return "stop";
  return null;
}

export function us30AllowedForFirm(firmId: string): boolean {
  return firmId !== "alphacapital";
}

export function symbolAllowedForFirm(firmId: string, symbol: string): boolean {
  if (symbol === "EURUSD" || symbol === "EURUSDc" || symbol === "EURUSD.pro") return true;
  if (firmId === "alphacapital") {
    return symbol === "BTCUSD" || symbol === "BTCUSDc" || symbol === "BTCUSD.r" || symbol === "BTCUSD.pro";
  }
  return isUs30Family(symbol) || isNas100Family(symbol) || isGoldFamily(symbol);
}

export function allowedSymbolHint(firmId: string): string {
  if (firmId === "alphacapital") return "EURUSD/EURUSDc/EURUSD.pro or BTCUSD/BTCUSDc/BTCUSD.r";
  return "EURUSD, US30, NAS100, or gold";
}

export function livePathSkipReason(firmId: string): string {
  return `symbol not on ${firmId} live path (EURUSD, US30, NAS100, gold)`;
}

/** WSF Market Watch: EURUSDc and DJ30.c. Other books keep the mapped name. */
export function remapLiveCopySymbol(firmId: string, mapped: string): string {
  if (firmId === "wsf") {
    if (mapped === "EURUSD") return "EURUSDc";
    if (isUs30Family(mapped)) return WSF_US30_PREFERRED;
    return mapped;
  }
  return mapped === "EURUSDc" ? "EURUSD" : mapped;
}

/** One-shot chart must already exist in Market Watch. US30 may not. */
export function oneshotChartSymbol(firmId: string, symbol: string): string {
  if (isUs30Family(symbol)) {
    return firmId === "wsf" ? "EURUSDc" : "EURUSD";
  }
  return alphaStartupChartSymbol(firmId, symbol);
}

export type ParsedLiveOrder = {
  action: LiveOrderAction;
  orderType: LiveOrderType;
  symbol: string;
  side: "BUY" | "SELL";
  useVolumeMin: boolean;
  volume: number | null;
  price: number | null;
  sl: number | null;
  tp: number | null;
  ticket: number | null;
  confirm: string;
};

export type LiveOrderParseResult =
  | { ok: true; fields: ParsedLiveOrder }
  | { ok: false; status: number; stage: string; reason: string };

function asString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function parseNumberField(
  value: unknown,
  name: string
): { ok: true; value: number | null } | { ok: false; reason: string } {
  if (value === undefined || value === null || value === "") {
    return { ok: true, value: null };
  }
  const parsed = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(parsed)) {
    return { ok: false, reason: `${name} must be a number` };
  }
  return { ok: true, value: parsed };
}

export function parseClientRequestId(
  value: unknown
): { ok: true; id: string | null } | { ok: false; reason: string } {
  if (value == null || value === "") return { ok: true, id: null };
  const id = asString(value).trim();
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) {
    return {
      ok: false,
      reason: "request_id must be 1-64 characters of letters, digits, underscore, or hyphen",
    };
  }
  return { ok: true, id };
}

export function parseLiveOrderRequest(input: {
  body: LiveOrderInput;
  expectedConfirm: string;
  defaultSymbol: string;
  firmId: LiveBroker | string;
}): LiveOrderParseResult {
  const { body, expectedConfirm, defaultSymbol, firmId } = input;
  if (body.live !== true) {
    return { ok: false, status: 400, stage: "confirm", reason: "live must be true — paper is the default" };
  }
  const confirm = asString(body.confirm);
  if (confirm !== expectedConfirm) {
    return { ok: false, status: 403, stage: "confirm", reason: `confirm must be exactly ${expectedConfirm}` };
  }

  const actionRaw = asString(body.action).toLowerCase();
  const orderTypeRaw = asString(body.order_type).toLowerCase();
  const sideHint = asString(body.side).toLowerCase();
  let orderType: LiveOrderType;
  if (orderTypeRaw === "market") {
    orderType = "market";
  } else if (orderTypeRaw === "buy_limit") {
    orderType = "buy_limit";
  } else if (orderTypeRaw === "sell_limit") {
    orderType = "sell_limit";
  } else if (orderTypeRaw === "buy_stop") {
    orderType = "buy_stop";
  } else if (orderTypeRaw === "sell_stop") {
    orderType = "sell_stop";
  } else if (orderTypeRaw === "limit") {
    orderType = sideHint === "sell" ? "sell_limit" : "buy_limit";
  } else if (orderTypeRaw === "stop") {
    orderType = sideHint === "sell" ? "sell_stop" : "buy_stop";
  } else if (orderTypeRaw === "") {
    orderType = "market";
  } else {
    return {
      ok: false,
      status: 400,
      stage: "order_type",
      reason: "order_type must be market, buy_limit, sell_limit, buy_stop, sell_stop, limit, or stop",
    };
  }

  const pending = isPendingOrderType(orderType);
  const actionResolved = actionRaw || (pending ? "open" : "scratch");
  if (
    actionResolved !== "scratch" &&
    actionResolved !== "open" &&
    actionResolved !== "close" &&
    actionResolved !== "cancel" &&
    actionResolved !== "modify"
  ) {
    return {
      ok: false,
      status: 400,
      stage: "action",
      reason: "action must be scratch, open, close, cancel, or modify",
    };
  }
  const action: LiveOrderAction = actionResolved;
  const alphaModify = alphaModifyBlocked(firmId, action);
  if (alphaModify) {
    return { ok: false, status: 409, stage: alphaModify.stage, reason: alphaModify.reason };
  }
  if (pending && action === "scratch") {
    return {
      ok: false,
      status: 400,
      stage: "action",
      reason: "scratch is market open+close only — use action=open with order_type=buy_limit",
    };
  }
  if (pending && action === "close") {
    return {
      ok: false,
      status: 400,
      stage: "action",
      reason: "close is for positions — use action=cancel to remove a pending order",
    };
  }
  if (pending && action === "modify") {
    return {
      ok: false,
      status: 400,
      stage: "action",
      reason: "modify is TRADE_ACTION_SLTP on an open position — not a pending",
    };
  }

  const symbol = asString(body.symbol) || defaultSymbol;
  if (!symbolAllowedForFirm(firmId, symbol)) {
    return { ok: false, status: 400, stage: "symbol", reason: `symbol not allowed — ${allowedSymbolHint(firmId)}` };
  }

  const sideRaw =
    asString(body.side).toLowerCase() || (isSellPending(orderType) ? "sell" : "buy");
  if (sideRaw !== "buy" && sideRaw !== "sell") {
    return { ok: false, status: 400, stage: "side", reason: "side must be buy or sell" };
  }
  if (isBuyPending(orderType) && sideRaw === "sell") {
    return { ok: false, status: 400, stage: "side", reason: `${orderType} requires side=buy` };
  }
  if (isSellPending(orderType) && sideRaw === "buy") {
    return { ok: false, status: 400, stage: "side", reason: `${orderType} requires side=sell` };
  }
  const side: "BUY" | "SELL" = sideRaw === "sell" ? "SELL" : "BUY";

  const priceField = parseNumberField(body.price, "price");
  if (!priceField.ok) return { ok: false, status: 400, stage: "price", reason: priceField.reason };
  const slField = parseNumberField(body.sl, "sl");
  if (!slField.ok) return { ok: false, status: 400, stage: "sl", reason: slField.reason };
  const tpField = parseNumberField(body.tp, "tp");
  if (!tpField.ok) return { ok: false, status: 400, stage: "tp", reason: tpField.reason };
  const ticketRaw = body.ticket !== undefined && body.ticket !== null && body.ticket !== "" ? body.ticket : body.order;
  const ticketField = parseNumberField(ticketRaw, "ticket");
  if (!ticketField.ok) return { ok: false, status: 400, stage: "ticket", reason: ticketField.reason };
  if (ticketField.value != null && (ticketField.value <= 0 || !Number.isInteger(ticketField.value))) {
    return { ok: false, status: 400, stage: "ticket", reason: "ticket must be a positive integer" };
  }
  if (action === "modify") {
    if (ticketField.value == null) {
      return { ok: false, status: 400, stage: "ticket", reason: "modify requires ticket" };
    }
    if (slField.value == null && tpField.value == null) {
      return { ok: false, status: 400, stage: "sl", reason: "modify requires sl and/or tp (0 clears)" };
    }
    if (slField.value != null && slField.value < 0) {
      return { ok: false, status: 400, stage: "sl", reason: "sl must be >= 0 (0 clears)" };
    }
    if (tpField.value != null && tpField.value < 0) {
      return { ok: false, status: 400, stage: "tp", reason: "tp must be >= 0 (0 clears)" };
    }
  }

  const opening = action === "open" || action === "scratch";
  const slOpen = slField.value != null && slField.value > 0 ? slField.value : null;
  const tpOpen = tpField.value != null && tpField.value > 0 ? tpField.value : null;
  if (opening) {
    if (slField.value != null && slField.value < 0) {
      return { ok: false, status: 400, stage: "sl", reason: "sl must be >= 0" };
    }
    if (tpField.value != null && tpField.value < 0) {
      return { ok: false, status: 400, stage: "tp", reason: "tp must be >= 0" };
    }
    if (pending) {
      if (priceField.value != null && priceField.value <= 0) {
        return { ok: false, status: 400, stage: "price", reason: "pending order requires price > 0 when set" };
      }
      if (slField.value != null && slField.value <= 0) {
        return { ok: false, status: 400, stage: "sl", reason: "sl must be greater than 0 when set" };
      }
      if (tpField.value != null && tpField.value <= 0) {
        return { ok: false, status: 400, stage: "tp", reason: "tp must be greater than 0 when set" };
      }
    }
    const sideErr = openSlTpSideError(
      side,
      slOpen,
      tpOpen,
      pending ? priceField.value : priceField.value,
      pending ? orderType : "market"
    );
    if (sideErr) {
      return { ok: false, status: 400, stage: sideErr.stage, reason: sideErr.reason };
    }
  }

  const volumeMinFlag = body.volume_min === true;
  const volumeConfirm = asJsonBool(body.volume_confirm) === true;
  const volumeField = parseNumberField(body.volume, "volume");
  if (!volumeField.ok) return { ok: false, status: 400, stage: "volume", reason: volumeField.reason };
  let volume = volumeField.value;
  let useVolumeMin = volumeMinFlag;
  if (volume != null) {
    if (volume <= 0) {
      return { ok: false, status: 400, stage: "volume", reason: "volume must be greater than 0" };
    }
    if (volume > LIVE_ORDER_VOLUME_HARD_MAX + 1e-8) {
      return {
        ok: false,
        status: 400,
        stage: "volume",
        reason: `volume exceeds hard max ${LIVE_ORDER_VOLUME_HARD_MAX} — refusing absurd size`,
      };
    }
    if (!volumeMinFlag && volume > MIN_LIVE_LOT + 1e-8 && !volumeConfirm) {
      return {
        ok: false,
        status: 400,
        stage: "volume",
        reason: "volume above 0.01 requires volume_confirm=true (confirm token is identity, not size intent)",
      };
    }
    if (volumeMinFlag) {
      if (volume > MIN_LIVE_LOT + 1e-8) {
        return {
          ok: false,
          status: 400,
          stage: "volume",
          reason: "volume_min=true refuses a larger volume — omit volume_min and pass volume_confirm=true",
        };
      }
      useVolumeMin = true;
      volume = MIN_LIVE_LOT;
    } else {
      useVolumeMin = false;
    }
  }
  if (action === "modify") {
    return {
      ok: true,
      fields: {
        action,
        orderType,
        symbol,
        side,
        useVolumeMin: false,
        volume: null,
        price: null,
        sl: slField.value,
        tp: tpField.value,
        ticket: ticketField.value,
        confirm,
      },
    };
  }

  if (action === "scratch") {
    if (volume != null && volume > MIN_LIVE_LOT + 1e-8) {
      return {
        ok: false,
        status: 400,
        stage: "volume",
        reason: "scratch is min-lot market open+close only — omit volume or pass volume_min=true",
      };
    }
    useVolumeMin = true;
  }

  if (opening && isLiveIndexFamily(symbol) && slOpen == null) {
    return {
      ok: false,
      status: 400,
      stage: "sl",
      reason: isNas100Family(symbol) ? "live NAS100 requires sl > 0" : "live US30 requires sl > 0",
    };
  }

  return {
    ok: true,
    fields: {
      action,
      orderType,
      symbol,
      side,
      useVolumeMin,
      volume,
      price: pending ? priceField.value : null,
      sl: slOpen,
      tp: tpOpen,
      ticket: ticketField.value,
      confirm,
    },
  };
}

/** HTTP routes must return JSON before typical client 120s cutoffs. */
export const LIVE_ORDER_HTTP_BUDGET_MS = 70_000;
/** One-shot wine/terminal64 wall clock. Must stay under the HTTP budget. */
export const WINE_ONESHOT_BUDGET_MS = 50_000;
/** In-process EA poll budget. Heartbeat must already be fresh. */
export const EA_ORDER_BUDGET_MS = 12_000;
export const EA_ORDER_POLL_MS = 100;
/** Browser / desk-context AbortSignal. Slightly above the server budget. */
export const LIVE_ORDER_CLIENT_BUDGET_MS = 75_000;
/** Client wait for the in-process EA path (seconds, not a one-shot). */
export const EA_ORDER_CLIENT_BUDGET_MS = 20_000;
/** 50 points = 5.0 pips on 5-digit FX. Auto limit stays on the passive side. */
export const LIMIT_OFFSET_POINTS = 50;
export const MIN_DESK_ORDER_VERSION = [1, 25] as const;
/** TRADE_ACTION_SLTP / action=modify needs the v1.27 request schema. */
export const MIN_DESK_MODIFY_VERSION = [1, 27] as const;
/** Market DEAL with sl/tp + SLTP fallback needs v1.28. */
export const MIN_DESK_MARKET_SLTP_VERSION = [1, 28] as const;
/** control.json entry block needs v1.30. */
export const MIN_DESK_CONTROL_VERSION = [1, 30] as const;

export function marketNeedsSltpVersion(input: {
  action: LiveOrderAction | string;
  orderType: LiveOrderType | string;
  sl: number | null;
  tp: number | null;
}): boolean {
  if (input.action !== "open" && input.action !== "scratch") return false;
  if (isPendingOrderType(input.orderType)) return false;
  return (input.sl != null && input.sl > 0) || (input.tp != null && input.tp > 0);
}

export function alphaModifyBlocked(
  firmId: string,
  action: LiveOrderAction | string
): { stage: string; reason: string } | null {
  if (firmId !== "alphacapital") return null;
  if (action !== "modify") return null;
  return {
    stage: "readonly",
    reason: "read-only — Alpha Capital refuses position modify",
  };
}
/**
 * Orphan request without a matching result is stale after this TTL.
 * In-flight leftovers (script died mid-restart) must not be OrderSent again.
 */
export const LIVE_ORDER_REQUEST_TTL_MS = 90_000;

export type OrphanClass = "absent" | "done" | "in_flight" | "stale";

export function parseRequestFields(text: string): {
  requestId: string;
  issuedAt: number | null;
} {
  let requestId = "";
  let issuedAt: number | null = null;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith("request_id=")) {
      requestId = line.slice("request_id=".length).trim();
    } else if (line.startsWith("issued_at=")) {
      const parsed = Number(line.slice("issued_at=".length).trim());
      issuedAt = Number.isFinite(parsed) && parsed > 0 ? parsed : null;
    }
  }
  return { requestId, issuedAt };
}

/** Node writes unix seconds; accept ms if a host already stamped that way. */
export function requestIssuedAtMs(issuedAt: number | null, fileMtimeMs: number): number {
  if (issuedAt == null || !Number.isFinite(issuedAt) || issuedAt <= 0) return fileMtimeMs;
  return issuedAt < 1e12 ? issuedAt * 1000 : issuedAt;
}

export function resultBelongsToRequest(
  resultId: string | null | undefined,
  requestId: string
): boolean {
  if (!requestId || !resultId) return false;
  return resultId === requestId;
}

export function classifyOrphanRequest(input: {
  requestPresent: boolean;
  requestId: string;
  issuedAt: number | null;
  fileMtimeMs: number;
  matchingResult: boolean;
  nowMs?: number;
  ttlMs?: number;
}): OrphanClass {
  if (!input.requestPresent) return "absent";
  if (input.matchingResult && input.requestId) return "done";
  const now = input.nowMs ?? Date.now();
  const origin = requestIssuedAtMs(input.issuedAt, input.fileMtimeMs);
  const age = now - origin;
  const ttl = input.ttlMs ?? LIVE_ORDER_REQUEST_TTL_MS;
  if (age >= ttl) return "stale";
  return "in_flight";
}

export function inFlightOrphanReason(requestId: string): string {
  const id = requestId || "unknown";
  return (
    `orphan desk_live_order_request ${id} has no matching result and is still within TTL — ` +
    `refusing a second OrderSend (host hang left request without response)`
  );
}

export function isTradeServerDisconnected(
  terminalConnected: boolean | null | undefined
): boolean {
  return terminalConnected === false;
}

export function resolveStartupServer(
  identityServer: string | null | undefined,
  expected: string,
  needle: string
): string {
  const server = (identityServer ?? "").trim();
  if (server && needle && server.includes(needle)) return server;
  return expected;
}

/** ACG Markets stores FX history under EURUSD.pro when the desk asks for EURUSD. */
export function quotesPathMatchesSymbol(
  fullPath: string,
  fileName: string,
  symbol: string
): boolean {
  const want = symbol.toUpperCase();
  const upper = fullPath.toUpperCase();
  const file = fileName.toUpperCase();
  if (upper.includes(`/${want}/`) || upper.includes(`\\${want}\\`) || file.startsWith(want)) {
    return true;
  }
  return upper.includes(`/${want}.`) || upper.includes(`\\${want}.`);
}

/** One-shot chart must open the ACG *.pro name or the script never gets quotes. */
export function alphaStartupChartSymbol(firmId: string, symbol: string): string {
  if (firmId !== "alphacapital") return symbol;
  const upper = symbol.toUpperCase();
  if (upper === "EURUSD" || upper === "EURUSDC") return "EURUSD.pro";
  return symbol;
}

export function resultMatchesRequest(
  resultId: string | null | undefined,
  requestId: string
): boolean {
  return resultBelongsToRequest(resultId, requestId);
}

export function remainingMs(deadlineMs: number, nowMs = Date.now()): number {
  return deadlineMs - nowMs;
}

export function deadlineExceeded(deadlineMs: number, nowMs = Date.now()): boolean {
  return nowMs >= deadlineMs;
}

export function httpTimeoutResult(input: {
  endpoint: string;
  requestId: string;
  winePrefix: string;
  login?: number | null;
  server?: string | null;
  reason?: string;
}): LiveOrderResult {
  return {
    ok: false,
    source: "seven-desk",
    endpoint: input.endpoint,
    requestId: input.requestId,
    stage: "timeout",
    reason:
      input.reason ??
      "live order exceeded HTTP deadline — wine one-shot aborted; no hang without JSON",
    login: input.login ?? null,
    server: input.server ?? null,
    winePrefix: input.winePrefix,
  };
}

export function disconnectedOrderReason(firmId: string, server: string | null): string {
  const book = server || firmId;
  return (
    `${firmId} trade server is disconnected (terminal_connected=false) — refusing OrderSend. ` +
    `${book} session is down (weekend FX / broker disconnect), not an auth failure.`
  );
}

export async function withDeadline<T>(
  work: Promise<T>,
  budgetMs: number,
  fallback: T
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<T>((resolve) => {
    timer = setTimeout(() => resolve(fallback), budgetMs);
  });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export function parseBridgeVersion(text: string): number[] | null {
  const match = /(?:^|\s)version=(\d+(?:\.\d+)*)/.exec(text);
  if (!match) return null;
  return match[1].split(".").map((part) => Number(part));
}

/** True only for an explicit `readonly=true` heartbeat field. Missing = trading. */
export function parseBridgeReadonly(text: string): boolean {
  return /(?:^|\s)readonly=true(?:\s|$)/i.test(text);
}

export function versionAtLeast(got: number[] | null, min: readonly number[]): boolean {
  if (!got || got.length === 0) return false;
  const n = Math.max(got.length, min.length);
  for (let i = 0; i < n; i += 1) {
    const a = got[i] ?? 0;
    const b = min[i] ?? 0;
    if (a > b) return true;
    if (a < b) return false;
  }
  return true;
}

export function resolvePendingPrice(input: {
  orderType: LiveOrderType;
  explicitPrice: number | null;
  bid: number | null;
  ask: number | null;
  point?: number;
}): { ok: true; price: number; source: "explicit" | "offset" } | { ok: false; reason: string } {
  if (!isPendingOrderType(input.orderType)) {
    return { ok: false, reason: "resolvePendingPrice is for buy/sell limit or stop" };
  }
  if (input.explicitPrice != null && input.explicitPrice > 0) {
    return { ok: true, price: input.explicitPrice, source: "explicit" };
  }
  const bid = input.bid;
  const ask = input.ask;
  const point = input.point && input.point > 0 ? input.point : 0.00001;
  if (bid == null || ask == null || bid <= 0 || ask <= 0) {
    return { ok: false, reason: "pending order needs price or bid/ask for the 50-point offset" };
  }
  const offset = LIMIT_OFFSET_POINTS * point;
  let price = 0;
  if (input.orderType === "buy_limit") price = bid - offset;
  else if (input.orderType === "sell_limit") price = ask + offset;
  else if (input.orderType === "buy_stop") price = ask + offset;
  else price = bid - offset;
  if (input.orderType === "buy_limit" && price >= ask) {
    return { ok: false, reason: "auto buy_limit would market (price >= ask) — refusing" };
  }
  if (input.orderType === "sell_limit" && price <= bid) {
    return { ok: false, reason: "auto sell_limit would market (price <= bid) — refusing" };
  }
  if (input.orderType === "buy_stop" && price <= ask) {
    return { ok: false, reason: "auto buy_stop would trigger immediately (price <= ask) — refusing" };
  }
  if (input.orderType === "sell_stop" && price >= bid) {
    return { ok: false, reason: "auto sell_stop would trigger immediately (price >= bid) — refusing" };
  }
  return { ok: true, price, source: "offset" };
}

export function resolveLimitPrice(input: {
  orderType: LiveOrderType;
  explicitPrice: number | null;
  bid: number | null;
  ask: number | null;
  point?: number;
}): { ok: true; price: number; source: "explicit" | "offset" } | { ok: false; reason: string } {
  return resolvePendingPrice(input);
}

export function isAlreadyFlatReason(reason: string): boolean {
  const text = reason.toLowerCase();
  return (
    text.includes("position vanished") ||
    /no open\b.*\bdesk position/.test(text) ||
    text.includes("no pending desk order to cancel") ||
    text.includes("already-flat") ||
    text.includes("already flat")
  );
}

export function eaNotReadyReason(input: {
  heartbeatFresh: boolean;
  version: number[] | null;
  tradeAllowed: boolean | null;
  algoAllowed: boolean | null;
  readonly?: boolean;
  action?: LiveOrderAction | string;
  needsMarketSltp?: boolean;
  controlPresent?: boolean;
}): string | null {
  if (!input.heartbeatFresh) {
    return "Mt5ArchBridge heartbeat is stale — refusing OrderSend (no wine one-shot fallback)";
  }
  if (input.readonly) {
    return "read-only bridge — refusing OrderSend (no wine one-shot fallback)";
  }
  const minVersion =
    input.action === "modify"
      ? MIN_DESK_MODIFY_VERSION
      : input.needsMarketSltp
        ? MIN_DESK_MARKET_SLTP_VERSION
        : MIN_DESK_ORDER_VERSION;
  if (!versionAtLeast(input.version, minVersion)) {
    const shown = input.version ? input.version.join(".") : "unknown";
    const need = minVersion.join(".");
    return (
      `Mt5ArchBridge v${shown} cannot in-process OrderSend — compile v${need}+ and reattach; ` +
      "not falling back to wine one-shot"
    );
  }
  if (
    input.controlPresent &&
    (input.action === "open" || input.action === "scratch") &&
    !versionAtLeast(input.version, MIN_DESK_CONTROL_VERSION)
  ) {
    const shown = input.version ? input.version.join(".") : "unknown";
    return (
      `control.json is present but Mt5ArchBridge v${shown} cannot enforce it — ` +
      `compile v${MIN_DESK_CONTROL_VERSION.join(".")}+ and reattach`
    );
  }
  if (input.tradeAllowed === false) {
    return "TERMINAL_TRADE_ALLOWED is false (Algo Trading off) — refusing OrderSend";
  }
  if (input.algoAllowed === false) {
    return "MQL_TRADE_ALLOWED is false — EA cannot OrderSend";
  }
  return null;
}

export function asJsonBool(value: unknown): boolean | null {
  if (typeof value === "boolean") return value;
  if (value === "true" || value === 1 || value === "1") return true;
  if (value === "false" || value === 0 || value === "0") return false;
  return null;
}
