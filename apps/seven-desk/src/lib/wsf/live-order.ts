import { spawn, spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, relative, resolve } from "node:path";
import { inspectBridgeFreshness } from "@/lib/bridge-freshness";
import { defaultLotsForSymbolFirm } from "@/lib/firms";
import { readBridgeQuote } from "@/lib/live-order/bridge-quotes";
import { openLiveQuoteJournal } from "@/lib/live-order/quote-journal";
import {
  EA_ORDER_BUDGET_MS,
  LIVE_ORDER_HTTP_BUDGET_MS,
  MIN_LIVE_LOT,
  WINE_ONESHOT_BUDGET_MS,
  asJsonBool,
  classifyOrphanRequest,
  disconnectedOrderReason,
  eaNotReadyReason,
  inFlightOrphanReason,
  marketNeedsSltpVersion,
  oneshotChartSymbol,
  parseBridgeReadonly,
  parseBridgeVersion,
  parseClientRequestId,
  parseLiveOrderRequest,
  parseRequestFields,
  remainingMs,
  resultBelongsToRequest,
  resultMatchesRequest,
  withDeadline,
} from "@/lib/live-order/guards";
import { runWineUntil, sleep } from "@/lib/live-order/wine-oneshot";
import { commonBridgeDirs, controlPresentInDirs } from "@/lib/live-order/common-bridge";
import {
  WSF_EXPECTED_LOGIN,
  WSF_LIVE_CONFIRM,
  WSF_SERVER_NEEDLE,
  resolveWsfOnlyPrefix,
  wsfBrandTerminalDir,
} from "@/lib/wsf/env";
import type { LiveOrderType } from "@/lib/live-order/types";
import type { WsfLiveOrderAction, WsfLiveOrderResult } from "@/lib/wsf/types";

export const WSF_LIVE_MAGIC = 20263847;
const FORBIDDEN_PREFIX_MARKERS = [".mt5-vantage", ".mt5-fpmarkets", ".mt5-exness"];
const SCRIPT_NAME = "WsfDeskLiveOrder";

export interface WsfLiveOrderInput {
  live: unknown;
  confirm: unknown;
  request_id?: unknown;
  action?: unknown;
  order_type?: unknown;
  symbol?: unknown;
  side?: unknown;
  volume?: unknown;
  volume_min?: unknown;
  volume_confirm?: unknown;
  price?: unknown;
  sl?: unknown;
  tp?: unknown;
  ticket?: unknown;
  order?: unknown;
}

export interface GuardOk {
  ok: true;
  action: WsfLiveOrderAction;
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
}

export interface GuardFail {
  ok: false;
  status: number;
  result: WsfLiveOrderResult;
}

function deskRoot(): string {
  return resolve(join(process.cwd(), process.cwd().endsWith("seven-desk") ? "." : "apps/seven-desk"));
}

function repoRoot(): string {
  const cwd = process.cwd();
  if (cwd.endsWith("seven-desk")) return resolve(join(cwd, "../.."));
  return resolve(cwd);
}

function fail(
  status: number,
  stage: string,
  reason: string,
  extra?: Partial<WsfLiveOrderResult>
): GuardFail {
  return {
    ok: false,
    status,
    result: {
      ok: false,
      source: "seven-desk",
      endpoint: extra?.endpoint ?? "/api/wsf/order",
      requestId: extra?.requestId ?? "",
      stage,
      reason,
      login: extra?.login ?? null,
      server: extra?.server ?? null,
      winePrefix: ".mt5-wsf",
      ...extra,
    },
  };
}

export function validateLiveOrderBody(body: WsfLiveOrderInput): GuardOk | GuardFail {
  const parsed = parseLiveOrderRequest({
    body,
    expectedConfirm: WSF_LIVE_CONFIRM,
    defaultSymbol: "EURUSDc",
    firmId: "wsf",
  });
  if (!parsed.ok) {
    return fail(parsed.status, parsed.stage, parsed.reason);
  }
  return { ok: true, ...parsed.fields };
}

function real(path: string): string {
  try {
    return resolve(path);
  } catch {
    return path;
  }
}

export function assertWsfOnlyPrefix(prefix: string): string | null {
  const resolved = real(prefix);
  const expected = real(resolveWsfOnlyPrefix());
  if (resolved !== expected) {
    return "WINEPREFIX is not ~/.mt5-wsf — refusing live order";
  }
  for (const marker of FORBIDDEN_PREFIX_MARKERS) {
    if (resolved.includes(marker)) {
      return `forbidden prefix ${marker} — refusing live order`;
    }
  }
  if (resolved.includes(".mt5-vantage") || resolved.includes(".mt5-fpmarkets")) {
    return "refusing Vantage/FP prefix";
  }
  return null;
}

function wsfPaths() {
  const prefix = resolveWsfOnlyPrefix();
  const prefixError = assertWsfOnlyPrefix(prefix);
  const brandDir = wsfBrandTerminalDir();
  const bridgeDir = join(brandDir, "MQL5", "Files", "mt5_arch");
  return {
    prefix,
    prefixError,
    brandDir,
    terminalExe: join(brandDir, "terminal64.exe"),
    metaEditor: join(brandDir, "MetaEditor64.exe"),
    scriptsDir: join(brandDir, "MQL5", "Scripts"),
    scriptSrcRepo: join(deskRoot(), "mql5", `${SCRIPT_NAME}.mq5`),
    scriptSrcPrefix: join(brandDir, "MQL5", "Scripts", `${SCRIPT_NAME}.mq5`),
    scriptEx5: join(brandDir, "MQL5", "Scripts", `${SCRIPT_NAME}.ex5`),
    bridgeDir,
    accountJson: join(bridgeDir, "account.json"),
    requestFile: join(bridgeDir, "wsf_desk_order_request.txt"),
    resultFile: join(bridgeDir, "wsf_desk_order_result.json"),
    configIni: join(brandDir, "wsf_desk_order.ini"),
    logsDir: join(brandDir, "logs"),
  };
}

function readBridgeIdentity(accountJson: string): {
  login: string | null;
  server: string | null;
  company: string | null;
  balance: number | null;
  terminalConnected: boolean | null;
  tradeAllowed: boolean | null;
  algoAllowed: boolean | null;
} {
  if (!existsSync(accountJson)) {
    return {
      login: null,
      server: null,
      company: null,
      balance: null,
      terminalConnected: null,
      tradeAllowed: null,
      algoAllowed: null,
    };
  }
  try {
    const raw = JSON.parse(readFileSync(accountJson, "utf8")) as Record<string, unknown>;
    return {
      login: raw.login != null ? String(raw.login) : null,
      server: raw.server != null ? String(raw.server) : null,
      company: raw.company != null ? String(raw.company) : null,
      balance: typeof raw.balance === "number" ? raw.balance : null,
      terminalConnected: asJsonBool(raw.terminal_connected),
      tradeAllowed: asJsonBool(raw.trade_allowed),
      algoAllowed: asJsonBool(raw.algo_allowed),
    };
  } catch {
    return {
      login: null,
      server: null,
      company: null,
      balance: null,
      terminalConnected: null,
      tradeAllowed: null,
      algoAllowed: null,
    };
  }
}

interface ProcRow {
  pid: number;
  prefix: string;
  cwd: string;
  cmd: string;
}

function listTerminal64(): ProcRow[] {
  const out: ProcRow[] = [];
  let names: string[] = [];
  try {
    names = readdirSync("/proc").filter((n) => /^\d+$/.test(n));
  } catch {
    return out;
  }
  for (const pid of names) {
    try {
      const cmd = readFileSync(`/proc/${pid}/cmdline`).toString("utf8").replace(/\0/g, " ");
      if (!cmd.includes("terminal64.exe") || cmd.includes("bash")) continue;
      let prefix = "";
      try {
        const env = readFileSync(`/proc/${pid}/environ`);
        for (const part of env.toString("utf8").split("\0")) {
          if (part.startsWith("WINEPREFIX=")) {
            prefix = real(part.slice("WINEPREFIX=".length));
            break;
          }
        }
      } catch {
        prefix = "";
      }
      if (!prefix) {
        try {
          const maps = readFileSync(`/proc/${pid}/maps`, "utf8");
          if (maps.includes(".mt5-wsf")) prefix = real(resolveWsfOnlyPrefix());
        } catch {
          prefix = "";
        }
      }
      let cwd = "";
      try {
        cwd = spawnSync("readlink", ["-f", `/proc/${pid}/cwd`], { encoding: "utf8" }).stdout.trim();
      } catch {
        cwd = "";
      }
      out.push({ pid: Number(pid), prefix, cwd, cmd });
    } catch {
      continue;
    }
  }
  return out;
}

function isWsfPrefixRow(row: ProcRow, prefix: string): boolean {
  const blob = `${row.prefix} ${row.cwd} ${row.cmd}`;
  if (blob.includes("Vantage") || blob.includes("FP Markets")) return false;
  if (FORBIDDEN_PREFIX_MARKERS.some((marker) => blob.includes(marker))) return false;
  if (row.prefix === prefix) return true;
  // Wine children sometimes omit WINEPREFIX; branded cwd is enough.
  return row.cwd.includes(".mt5-wsf") && row.cwd.includes("WSFmarkets MT5 Terminal");
}

async function stopWsfBrandTerminals(prefix: string): Promise<number[]> {
  const stopped: number[] = [];
  for (const row of listTerminal64()) {
    if (!isWsfPrefixRow(row, prefix)) continue;
    try {
      process.kill(row.pid, "SIGTERM");
      stopped.push(row.pid);
    } catch {
      // already gone
    }
  }
  const deadline = Date.now() + 4000;
  while (Date.now() < deadline) {
    const still = listTerminal64().filter((row) => stopped.includes(row.pid));
    if (still.length === 0) break;
    await sleep(200);
  }
  for (const row of listTerminal64()) {
    if (!stopped.includes(row.pid)) continue;
    try {
      process.kill(row.pid, "SIGKILL");
    } catch {
      // gone
    }
  }
  return stopped;
}

function wineEnv(prefix: string): NodeJS.ProcessEnv {
  const env = { ...process.env };
  env.WINEPREFIX = prefix;
  env.WINEARCH = "win64";
  env.WINEDEBUG = "-all";
  env.DISPLAY = process.env.DISPLAY || ":0";
  delete env.WAYLAND_DISPLAY;
  delete env.LD_PRELOAD;
  env.WINEDLLOVERRIDES = process.env.WINEDLLOVERRIDES || "d3d11=b;d3d12=b;dxgi=b";
  return env;
}

function compileScript(paths: ReturnType<typeof wsfPaths>): string | null {
  if (!existsSync(paths.scriptSrcRepo)) {
    return `desk MQL source missing at ${relative(repoRoot(), paths.scriptSrcRepo)}`;
  }
  writeFileSync(paths.scriptSrcPrefix, readFileSync(paths.scriptSrcRepo));
  const needCompile =
    !existsSync(paths.scriptEx5) ||
    statSync(paths.scriptSrcPrefix).mtimeMs > statSync(paths.scriptEx5).mtimeMs;
  if (!needCompile) return null;
  const result = spawnSync(
    "wine",
    [paths.metaEditor, `/compile:${SCRIPT_NAME}.mq5`, "/log"],
    {
      cwd: paths.scriptsDir,
      encoding: "utf8",
      timeout: 40000,
      env: wineEnv(paths.prefix),
    }
  );
  if (!existsSync(paths.scriptEx5)) {
    let hint = result.stderr?.slice(0, 180) || `compile exit ${result.status}`;
    const logPath = join(paths.scriptsDir, `${SCRIPT_NAME}.log`);
    if (existsSync(logPath)) {
      const raw = readFileSync(logPath);
      const text =
        raw[1] === 0
          ? raw.toString("utf16le")
          : raw.toString("utf8");
      const last = text.split(/\r?\n/).filter((l) => l.trim()).slice(-4).join(" | ");
      if (last) hint = last.slice(0, 240);
    }
    return `MetaEditor compile failed: ${hint}`;
  }
  return null;
}

function writeAsciiCrlf(path: string, text: string): void {
  writeFileSync(path, text.replace(/\n/g, "\r\n"), { encoding: "ascii" });
}

function writeRequest(paths: ReturnType<typeof wsfPaths>, parsed: GuardOk, requestId: string): void {
  const body = [
    `request_id=${requestId}`,
    `action=${parsed.action}`,
    `symbol=${parsed.symbol}`,
    `side=${parsed.side}`,
    `confirm=${parsed.confirm}`,
    `volume=${parsed.volume ?? (parsed.useVolumeMin ? MIN_LIVE_LOT : defaultLotsForSymbolFirm("wsf", parsed.symbol))}`,
    `use_volume_min=${parsed.useVolumeMin ? 1 : 0}`,
    `order_type=${parsed.orderType}`,
    `price=${parsed.price ?? 0}`,
    `sl=${parsed.sl ?? 0}`,
    `tp=${parsed.tp ?? 0}`,
    `ticket=${parsed.ticket ?? 0}`,
    `magic=${WSF_LIVE_MAGIC}`,
    `issued_at=${Math.floor(Date.now() / 1000)}`,
    `expect_login=${WSF_EXPECTED_LOGIN}`,
    `expect_confirm=${WSF_LIVE_CONFIRM}`,
    `expect_needle=${WSF_SERVER_NEEDLE}`,
    "",
  ].join("\n");
  writeFileSync(paths.requestFile, body, { encoding: "utf8" });
  writeFileSync(join(paths.bridgeDir, "desk_live_order_request.txt"), body, { encoding: "utf8" });
}

function wsfEaResultFile(paths: ReturnType<typeof wsfPaths>): string {
  return join(paths.bridgeDir, "desk_live_order_result.json");
}

function wsfClaimFile(paths: ReturnType<typeof wsfPaths>): string {
  return join(paths.bridgeDir, "wsf_desk_order_claimed.txt");
}

function inspectWsfOrphan(paths: ReturnType<typeof wsfPaths>): {
  class: ReturnType<typeof classifyOrphanRequest>;
  requestId: string;
} {
  let requestPresent = false;
  let requestId = "";
  let issuedAt: number | null = null;
  let fileMtimeMs = 0;
  if (existsSync(paths.requestFile)) {
    requestPresent = true;
    const fields = parseRequestFields(readFileSync(paths.requestFile, "utf8"));
    requestId = fields.requestId;
    issuedAt = fields.issuedAt;
    try {
      fileMtimeMs = statSync(paths.requestFile).mtimeMs;
    } catch {
      fileMtimeMs = 0;
    }
  } else if (existsSync(wsfClaimFile(paths))) {
    requestPresent = true;
    requestId = readFileSync(wsfClaimFile(paths), "utf8").trim();
    try {
      fileMtimeMs = statSync(wsfClaimFile(paths)).mtimeMs;
    } catch {
      fileMtimeMs = 0;
    }
  }
  let matchingResult = false;
  if (requestId && existsSync(paths.resultFile)) {
    const parsed = parseResultJson(readFileSync(paths.resultFile, "utf8"));
    matchingResult = resultBelongsToRequest(parsed.requestId, requestId);
  }
  const klass = classifyOrphanRequest({
    requestPresent,
    requestId,
    issuedAt,
    fileMtimeMs,
    matchingResult,
  });
  if (klass === "stale" || klass === "done") {
    try {
      unlinkSync(paths.requestFile);
    } catch {
      // ignore
    }
    try {
      unlinkSync(wsfClaimFile(paths));
    } catch {
      // ignore
    }
    if (klass === "stale" && existsSync(paths.resultFile)) {
      try {
        unlinkSync(paths.resultFile);
      } catch {
        // ignore
      }
    }
  }
  return { class: klass, requestId };
}

function writeStartupIni(paths: ReturnType<typeof wsfPaths>, symbol: string): string | null {
  const text = `[Common]
Login=${WSF_EXPECTED_LOGIN}
Server=WSFmarkets-Server
ProxyEnable=0
KeepPrivate=1
NewsEnable=0
CertInstall=1
[Charts]
MaxBars=100000
PreloadCharts=1
[Experts]
AllowLiveTrading=1
Enabled=1
Account=1
Profile=1
[StartUp]
Script=${SCRIPT_NAME}
Symbol=${symbol}
Period=M1
ShutdownTerminal=1
`;
  if (/password/i.test(text)) return "refusing: password key would be written to ini";
  writeAsciiCrlf(paths.configIni, text);
  return null;
}

function parseResultJson(text: string): Partial<WsfLiveOrderResult> {
  try {
    const raw = JSON.parse(text) as Record<string, unknown>;
    return {
      ok: raw.ok === true,
      requestId: raw.request_id != null ? String(raw.request_id) : "",
      stage: raw.stage != null ? String(raw.stage) : "",
      reason: raw.reason != null ? String(raw.reason) : "",
      login: raw.login != null ? Number(raw.login) : null,
      server: raw.server != null ? String(raw.server) : null,
      company: raw.company != null ? String(raw.company) : undefined,
      symbol: raw.symbol != null ? String(raw.symbol) : undefined,
      volume: typeof raw.volume === "number" ? raw.volume : undefined,
      side: raw.side != null ? String(raw.side) : undefined,
      orderType: raw.order_type != null ? String(raw.order_type) : undefined,
      price: typeof raw.price === "number" ? raw.price : undefined,
      sl: typeof raw.sl === "number" ? raw.sl : undefined,
      tp: typeof raw.tp === "number" ? raw.tp : undefined,
      order: typeof raw.order === "number" ? raw.order : undefined,
      ticket: typeof raw.ticket === "number" ? raw.ticket : typeof raw.order === "number" ? raw.order : undefined,
      position: typeof raw.position === "number" ? raw.position : undefined,
      dealOpen: typeof raw.deal_open === "number" ? raw.deal_open : undefined,
      dealClose: typeof raw.deal_close === "number" ? raw.deal_close : undefined,
      openPrice: typeof raw.open_price === "number" ? raw.open_price : undefined,
      closePrice: typeof raw.close_price === "number" ? raw.close_price : undefined,
      profit: typeof raw.profit === "number" ? raw.profit : undefined,
      holdMs: typeof raw.hold_ms === "number" ? raw.hold_ms : undefined,
      balanceAfter: typeof raw.balance_after === "number" ? raw.balance_after : undefined,
      closeRetcode: typeof raw.close_retcode === "number" ? raw.close_retcode : undefined,
    };
  } catch {
    return { ok: false, stage: "result", reason: "result JSON parse failed" };
  }
}

function readLogText(path: string): string {
  const raw = readFileSync(path);
  if (raw.length >= 2 && raw[1] === 0) return raw.toString("utf16le");
  return raw.toString("utf8");
}

function enrichFromJournal(
  paths: ReturnType<typeof wsfPaths>,
  result: WsfLiveOrderResult
): WsfLiveOrderResult {
  if (!existsSync(paths.logsDir)) return result;
  const today = new Date();
  const stamp = `${today.getFullYear()}${String(today.getMonth() + 1).padStart(2, "0")}${String(today.getDate()).padStart(2, "0")}`;
  const logPath = join(paths.logsDir, `${stamp}.log`);
  if (!existsSync(logPath)) return result;
  let text = "";
  try {
    text = readLogText(logPath);
  } catch {
    return result;
  }
  const needle = result.requestId ? `7desk-${result.requestId}` : "";
  const lines = text.split(/\r?\n/).filter((line) => {
    if (!line.includes("149736") || !/EURUSD/i.test(line)) return false;
    if (needle && line.includes(needle)) return true;
    if (result.order && line.includes(String(result.order))) return true;
    if (/deal #\d+/.test(line)) return true;
    return false;
  });
  const dealRe =
    /deal #(\d+)\s+(buy|sell)\s+([\d.]+)\s+(\S+)\s+at\s+([\d.]+).*order #(\d+)/i;
  const timeRe = /(\d{2}:\d{2}:\d{2}\.\d+)/;
  const deals: Array<{ deal: number; side: string; volume: number; symbol: string; price: number; order: number; time: string }> = [];
  for (const line of lines) {
    const m = line.match(dealRe);
    if (!m) continue;
    deals.push({
      deal: Number(m[1]),
      side: m[2].toUpperCase(),
      volume: Number(m[3]),
      symbol: m[4],
      price: Number(m[5]),
      order: Number(m[6]),
      time: line.match(timeRe)?.[1] || "",
    });
  }
  if (deals.length === 0) return result;
  const open = deals.find((d) => d.side === (result.side || "BUY")) || deals[0];
  const close = [...deals].reverse().find((d) => d !== open) || deals[1];
  const next = { ...result };
  if (open) {
    if (!next.dealOpen) next.dealOpen = open.deal;
    if (!next.openPrice) next.openPrice = open.price;
    if (!next.order) next.order = open.order;
    if (!next.symbol) next.symbol = open.symbol;
    if (!next.volume) next.volume = open.volume;
    next.journalOpen = `${open.time} deal ${open.deal} ${open.side} ${open.volume} ${open.symbol} @ ${open.price}`;
  }
  if (close) {
    if (!next.dealClose) next.dealClose = close.deal;
    if (!next.closePrice) next.closePrice = close.price;
    next.journalClose = `${close.time} deal ${close.deal} ${close.side} ${close.volume} ${close.symbol} @ ${close.price}`;
  }
  return next;
}

function isGenericWsfRow(row: ProcRow, prefix: string): boolean {
  return isWsfPrefixRow(row, prefix) && /\/Program Files\/MetaTrader 5\/?$/.test(row.cwd);
}

function restoreWsfTerminal(paths: ReturnType<typeof wsfPaths>): string {
  const leftover: number[] = [];
  for (const row of listTerminal64()) {
    if (!isGenericWsfRow(row, paths.prefix)) continue;
    try {
      process.kill(row.pid, "SIGTERM");
      leftover.push(row.pid);
    } catch {
      // gone
    }
  }
  const helper = join(repoRoot(), "scripts/21-start-broker-background.sh");
  const child = spawn(helper, ["wsf"], {
    detached: true,
    stdio: "ignore",
  });
  child.unref();
  const extra = leftover.length ? `; stopped generic leftover ${leftover.join(",")}` : "";
  return `restored WSF brand terminal via background helper pid ${child.pid ?? "?"}${extra}`;
}

function newRequestId(): string {
  return `d${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
}

export interface WsfLiveOrderOptions {
  requestId?: string;
  deadlineMs?: number;
  allowOneshot?: boolean;
}

export async function executeWsfLiveOrder(
  body: WsfLiveOrderInput,
  endpoint = "/api/wsf/order",
  options: WsfLiveOrderOptions = {}
): Promise<{ status: number; result: WsfLiveOrderResult }> {
  const requestId = options.requestId || newRequestId();
  const deadlineMs = options.deadlineMs ?? Date.now() + LIVE_ORDER_HTTP_BUDGET_MS;
  const parsed = validateLiveOrderBody(body);
  if (!parsed.ok) {
    parsed.result.requestId = requestId;
    parsed.result.endpoint = endpoint;
    return { status: parsed.status, result: parsed.result };
  }

  const paths = wsfPaths();
  if (paths.prefixError) {
    return { status: 409, result: fail(409, "prefix", paths.prefixError, { requestId, endpoint }).result };
  }
  if (!existsSync(paths.prefix) || !existsSync(paths.terminalExe)) {
    return {
      status: 409,
      result: fail(409, "prefix", "WSF brand terminal is not installed under ~/.mt5-wsf", {
        requestId,
        endpoint,
      }).result,
    };
  }
  if (!existsSync(paths.metaEditor)) {
    return {
      status: 409,
      result: fail(409, "compile", "WSF MetaEditor64.exe missing", { requestId, endpoint }).result,
    };
  }

  const identity = readBridgeIdentity(paths.accountJson);
  if (identity.login !== WSF_EXPECTED_LOGIN) {
    return {
      status: 409,
      result: fail(409, "account", "file-bridge login is not 149736 — refusing OrderSend", {
        requestId,
        endpoint,
        login: identity.login ? Number(identity.login) : null,
        server: identity.server,
      }).result,
    };
  }
  if (!identity.server || !identity.server.includes(WSF_SERVER_NEEDLE)) {
    return {
      status: 409,
      result: fail(409, "account", "file-bridge server is not WSF — refusing OrderSend", {
        requestId,
        endpoint,
        login: Number(identity.login),
        server: identity.server,
      }).result,
    };
  }
  if (identity.terminalConnected === false) {
    return {
      status: 409,
      result: fail(409, "connect", disconnectedOrderReason("wsf", identity.server), {
        requestId,
        endpoint,
        login: Number(identity.login),
        server: identity.server,
      }).result,
    };
  }

  if (
    !parsed.useVolumeMin &&
    parsed.volume == null &&
    parsed.action !== "cancel" &&
    parsed.action !== "close" &&
    parsed.action !== "modify"
  ) {
    parsed.volume = defaultLotsForSymbolFirm("wsf", parsed.symbol);
  }

  const freshness = inspectBridgeFreshness({
    bridgeDirs: [paths.bridgeDir],
    winePrefix: paths.prefix,
  });
  const hbFile = join(paths.bridgeDir, "heartbeat.txt");
  const hbText = existsSync(hbFile) ? readFileSync(hbFile, "utf8") : "";
  const version = parseBridgeVersion(hbText);
  const eaBlocked = eaNotReadyReason({
    heartbeatFresh: freshness.heartbeatFresh,
    version,
    tradeAllowed: identity.tradeAllowed,
    algoAllowed: identity.algoAllowed,
    readonly: parseBridgeReadonly(hbText),
    action: parsed.action,
    needsMarketSltp: marketNeedsSltpVersion(parsed),
    controlPresent: controlPresentInDirs([
      paths.bridgeDir,
      ...commonBridgeDirs(paths.prefix),
    ]),
  });
  if (eaBlocked) {
    return {
      status: 409,
      result: fail(409, "ea", eaBlocked, {
        requestId,
        endpoint,
        login: Number(identity.login),
        server: identity.server,
        sendPath: "ea",
      }).result,
    };
  }

  const quote = readBridgeQuote({
    bridgeDirs: [paths.bridgeDir],
    symbol: parsed.symbol,
    heartbeatFresh: freshness.heartbeatFresh,
  });
  const lots = parsed.volume ?? (parsed.useVolumeMin ? MIN_LIVE_LOT : defaultLotsForSymbolFirm("wsf", parsed.symbol));
  const qj = openLiveQuoteJournal({
    requestId,
    firm: "wsf",
    symbol: parsed.symbol,
    side: parsed.side,
    action: parsed.action,
    orderType: parsed.orderType,
    lots,
    intendedPrice: parsed.price,
    quote,
    sendPath: "ea",
  });
  writeRequest(paths, parsed, requestId);
  const eaDeadline = Date.now() + Math.min(EA_ORDER_BUDGET_MS, Math.max(500, remainingMs(deadlineMs) - 1000));
  while (Date.now() < eaDeadline) {
    for (const resultFile of [wsfEaResultFile(paths), paths.resultFile]) {
      if (!existsSync(resultFile)) continue;
      const fromFile = parseResultJson(readFileSync(resultFile, "utf8"));
      if (!resultMatchesRequest(fromFile.requestId, requestId)) continue;
      const status = fromFile.ok === true ? 200 : fromFile.stage === "timeout" ? 504 : 409;
      const result = {
        ok: fromFile.ok === true,
        source: "seven-desk" as const,
        endpoint,
        requestId,
        stage: fromFile.stage || "unknown",
        reason: fromFile.reason || "",
        login: fromFile.login ?? Number(identity.login),
        server: fromFile.server ?? identity.server,
        company: fromFile.company ?? identity.company ?? undefined,
        symbol: fromFile.symbol ?? parsed.symbol,
        volume: fromFile.volume ?? parsed.volume ?? undefined,
        side: fromFile.side ?? parsed.side,
        orderType: fromFile.orderType ?? parsed.orderType,
        price: fromFile.price ?? parsed.price ?? undefined,
        sl: fromFile.sl ?? parsed.sl ?? undefined,
        tp: fromFile.tp ?? parsed.tp ?? undefined,
        order: fromFile.order,
        ticket: fromFile.ticket ?? fromFile.order,
        position: fromFile.position,
        dealOpen: fromFile.dealOpen,
        dealClose: fromFile.dealClose,
        openPrice: fromFile.openPrice,
        closePrice: fromFile.closePrice,
        profit: fromFile.profit,
        holdMs: fromFile.holdMs,
        balanceAfter: fromFile.balanceAfter,
        closeRetcode: fromFile.closeRetcode,
        winePrefix: ".mt5-wsf",
        restoreNote: "ea path — terminal left running",
        sendPath: "ea" as const,
      };
      qj.finish(result);
      return { status, result };
    }
    await sleep(100);
  }
  try {
    unlinkSync(join(paths.bridgeDir, "desk_live_order_request.txt"));
  } catch {
    // gone
  }
  if (!options.allowOneshot) {
    const blocked = fail(
      409,
      "ea",
      "EA did not claim desk_live_order_request — attach/recompile Mt5ArchBridge v1.25+; not falling back to wine one-shot",
      {
        requestId,
        endpoint,
        login: Number(identity.login),
        server: identity.server,
        sendPath: "ea",
      }
    ).result;
    qj.finish(blocked);
    return { status: 409, result: blocked };
  }

  const compileError = compileScript(paths);
  if (compileError) {
    const compiled = fail(500, "compile", compileError, {
      requestId,
      endpoint,
      login: Number(identity.login),
      server: identity.server,
    }).result;
    qj.finish(compiled);
    return { status: 500, result: compiled };
  }

  const orphan = inspectWsfOrphan(paths);
  if (orphan.class === "in_flight") {
    const blocked = fail(409, "orphan", inFlightOrphanReason(orphan.requestId), {
      requestId,
      endpoint,
      login: Number(identity.login),
      server: identity.server,
    }).result;
    qj.finish(blocked);
    return { status: 409, result: blocked };
  }

  const iniError = writeStartupIni(paths, oneshotChartSymbol("wsf", parsed.symbol));
  if (iniError) {
    const iniFail = fail(500, "ini", iniError, { requestId, endpoint }).result;
    qj.finish(iniFail);
    return { status: 500, result: iniFail };
  }
  if (existsSync(paths.resultFile)) {
    try {
      unlinkSync(paths.resultFile);
    } catch {
      // ignore
    }
  }
  qj.finish({ ok: false, stage: "ea" });
  const oneshotQuote = readBridgeQuote({
    bridgeDirs: [paths.bridgeDir],
    symbol: parsed.symbol,
    heartbeatFresh: freshness.heartbeatFresh,
  });
  const qjOneshot = openLiveQuoteJournal({
    requestId,
    firm: "wsf",
    symbol: parsed.symbol,
    side: parsed.side,
    action: parsed.action,
    orderType: parsed.orderType,
    lots,
    intendedPrice: parsed.price,
    quote: oneshotQuote,
    sendPath: "oneshot",
  });
  writeRequest(paths, parsed, requestId);

  const stopped = await stopWsfBrandTerminals(paths.prefix);
  const wineDeadline = Math.min(deadlineMs - 2000, Date.now() + WINE_ONESHOT_BUDGET_MS);
  let parsedResult: Partial<WsfLiveOrderResult> = {};
  try {
    const wine = await runWineUntil({
      cwd: paths.brandDir,
      args: ["./terminal64.exe", "/portable", "/config:wsf_desk_order.ini"],
      env: wineEnv(paths.prefix),
      deadlineMs: wineDeadline,
      isDone: () => {
        if (!existsSync(paths.resultFile)) return false;
        const parsedFile = parseResultJson(readFileSync(paths.resultFile, "utf8"));
        return resultMatchesRequest(parsedFile.requestId, requestId);
      },
      onAbort: async () => {
        await stopWsfBrandTerminals(paths.prefix);
      },
    });

    if (existsSync(paths.resultFile)) {
      const fromFile = parseResultJson(readFileSync(paths.resultFile, "utf8"));
      if (resultMatchesRequest(fromFile.requestId, requestId)) {
        parsedResult = fromFile;
      }
    }
    if (!parsedResult.stage) {
      parsedResult = {
        ok: false,
        stage: "timeout",
        reason: wine.timedOut
          ? "wine one-shot exceeded deadline — no matching result json"
          : `one-shot produced no result (wine status ${wine.exitCode}${
              remainingMs(deadlineMs) < 0 ? " after HTTP budget" : ""
            })`,
      };
    }
  } finally {
    await stopWsfBrandTerminals(paths.prefix);
    try {
      unlinkSync(paths.requestFile);
    } catch {
      // ignore
    }
    try {
      unlinkSync(wsfClaimFile(paths));
    } catch {
      // ignore
    }
  }

  const base: WsfLiveOrderResult = {
    ok: parsedResult.ok === true,
    source: "seven-desk",
    endpoint,
    requestId,
    stage: parsedResult.stage || "unknown",
    reason: parsedResult.reason || "",
    login: parsedResult.login ?? Number(identity.login),
    server: parsedResult.server ?? identity.server,
    company: parsedResult.company ?? identity.company ?? undefined,
    symbol: parsedResult.symbol ?? parsed.symbol,
    volume: parsedResult.volume,
    side: parsedResult.side ?? parsed.side,
    orderType: parsedResult.orderType ?? parsed.orderType,
    price: parsedResult.price ?? parsed.price ?? undefined,
    sl: parsedResult.sl ?? parsed.sl ?? undefined,
    tp: parsedResult.tp ?? parsed.tp ?? undefined,
    order: parsedResult.order,
    ticket: parsedResult.ticket ?? parsedResult.order,
    position: parsedResult.position,
    dealOpen: parsedResult.dealOpen,
    dealClose: parsedResult.dealClose,
    openPrice: parsedResult.openPrice,
    closePrice: parsedResult.closePrice,
    profit: parsedResult.profit,
    holdMs: parsedResult.holdMs,
    balanceAfter: parsedResult.balanceAfter,
    closeRetcode: parsedResult.closeRetcode,
    winePrefix: ".mt5-wsf",
    stoppedWsfPids: stopped,
    restoreNote: "",
  };

  const enriched = enrichFromJournal(paths, base);
  try {
    unlinkSync(paths.configIni);
  } catch {
    // leftover ini is not a secret (login/server only) but drop it anyway
  }
  enriched.restoreNote = restoreWsfTerminal(paths);
  if (enriched.login != null && Number(enriched.login) !== Number(WSF_EXPECTED_LOGIN)) {
    enriched.ok = false;
    enriched.stage = "account";
    enriched.reason = "result login is not 149736";
  }
  const status = enriched.ok ? 200 : enriched.stage === "timeout" ? 504 : 409;
  qjOneshot.finish(enriched);
  return { status, result: enriched };
}

export function homeRelativePrefix(): string {
  return join("~", relative(homedir(), resolveWsfOnlyPrefix()) || ".mt5-wsf");
}

export function handleWsfLiveOrderPost(endpoint: string, forceAction?: WsfLiveOrderAction) {
  return async (request: Request): Promise<Response> => {
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return Response.json(
        {
          ok: false,
          source: "seven-desk",
          endpoint,
          stage: "body",
          reason: "JSON body required",
          winePrefix: ".mt5-wsf",
        },
        { status: 400 }
      );
    }
    const payload = body && typeof body === "object" ? (body as Record<string, unknown>) : {};
    const parsedRequestId = parseClientRequestId(payload.request_id);
    if (!parsedRequestId.ok) {
      return Response.json(
        fail(400, "request_id", parsedRequestId.reason, { endpoint }).result,
        { status: 400 }
      );
    }
    const requestId = parsedRequestId.id || newRequestId();
    const deadlineMs = Date.now() + LIVE_ORDER_HTTP_BUDGET_MS;
    const { status, result } = await withDeadline(
      executeWsfLiveOrder(
        {
          live: payload.live,
          confirm: payload.confirm,
          action: forceAction ?? payload.action,
          order_type: payload.order_type,
          symbol: payload.symbol,
          side: payload.side,
          volume: payload.volume,
          volume_min: payload.volume_min,
          volume_confirm: payload.volume_confirm,
          price: payload.price,
          sl: payload.sl,
          tp: payload.tp,
          ticket: payload.ticket,
          order: payload.order,
        },
        endpoint,
        { requestId, deadlineMs }
      ),
      LIVE_ORDER_HTTP_BUDGET_MS,
      {
        status: 504,
        result: {
          ok: false,
          source: "seven-desk",
          endpoint,
          requestId,
          stage: "timeout",
          reason:
            "live order exceeded HTTP deadline — wine one-shot aborted; no hang without JSON",
          login: null,
          server: null,
          winePrefix: ".mt5-wsf",
        },
      }
    );
    return Response.json(result, { status });
  };
}
