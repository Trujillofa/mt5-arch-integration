import { DEFAULT_DESK_LOTS, defaultLotsForFirm } from "@/lib/firms";
import { SEED_QUOTES } from "@/lib/quotes";
import { seedDesk } from "@/lib/seed";
import type { DeskState } from "@/lib/types";

export const STORAGE_KEY = "sevendesk.v1";

type PersistShape = Pick<
  DeskState,
  | "accounts"
  | "copySettings"
  | "masterId"
  | "blotter"
  | "positions"
  | "quotes"
  | "selectedAccountId"
>;

function migrateOperatorLogins(state: DeskState): DeskState {
  return {
    ...state,
    accounts: state.accounts.map((account) => {
      if (account.firmId === "fundednext") {
        if (account.login === "13981906" && account.server === "FundedNext-Server 2") {
          return account;
        }
        return {
          ...account,
          login: "13981906",
          server: "FundedNext-Server 2",
          platform: "MT5",
        };
      }
      if (account.firmId === "wsf") {
        if (account.login === "4013" || account.login === "") {
          return {
            ...account,
            login: "149736",
            server: "WSFmarkets-Server",
            platform: "MT5",
          };
        }
      }
      if (account.firmId === "ftmo") {
        if (account.login === "541163357" && account.server === "FTMO-Server4") {
          return account;
        }
        if (account.login === "51022981" || account.server === "FTMO-Server") {
          return {
            ...account,
            login: "541163357",
            server: "FTMO-Server4",
            platform: "MT5",
          };
        }
      }
      if (account.firmId === "alphacapital") {
        if (account.login === "2765247" && account.server === "ACGMarkets-Main") {
          return account;
        }
        return {
          ...account,
          login: "2765247",
          server: "ACGMarkets-Main",
          platform: "MT5",
        };
      }
      if (account.firmId === "fundingpips") {
        if (account.login === "11669306" && account.server === "FundingPips2-SIM") {
          return account;
        }
        return {
          ...account,
          login: "11669306",
          server: "FundingPips2-SIM",
          platform: "MT5",
        };
      }
      if (account.firmId === "neomaa") {
        if (account.login === "7745107" && account.server === "Neomaaa-global") {
          return account;
        }
        return {
          ...account,
          login: "7745107",
          server: "Neomaaa-global",
          platform: "MT5",
        };
      }
      if (account.firmId === "fortraders") {
        if (
          account.login === "737150" &&
          account.server === "FTTrading-Server" &&
          account.platform === "MT5"
        ) {
          return account;
        }
        return {
          ...account,
          login: "737150",
          server: "FTTrading-Server",
          platform: "MT5",
        };
      }
      return account;
    }),
  };
}

export function mergeSeedQuotes(quotes: DeskState["quotes"]): DeskState["quotes"] {
  const have = new Set(quotes.map((quote) => quote.symbol));
  const missing = SEED_QUOTES.filter((quote) => !have.has(quote.symbol)).map((quote) => ({
    ...quote,
  }));
  return missing.length === 0 ? quotes : [...quotes, ...missing];
}

function migrateSymbolMaps(state: DeskState): DeskState {
  return {
    ...state,
    copySettings: state.copySettings.map((row) => {
      const account = state.accounts.find((item) => item.id === row.slaveAccountId);
      if (account?.firmId !== "fundingpips") return row;
      if (!Object.prototype.hasOwnProperty.call(row.symbolMap, "NAS100")) return row;
      const next = { ...row.symbolMap };
      delete next.NAS100;
      return { ...row, symbolMap: next };
    }),
  };
}

function migrateCopyLots(state: DeskState): DeskState {
  return {
    ...state,
    copySettings: state.copySettings.map((row) => {
      const account = state.accounts.find((item) => item.id === row.slaveAccountId);
      if (!account) return row;
      const lots = defaultLotsForFirm(account.firmId);
      return {
        ...row,
        lotMultiplier: lots / DEFAULT_DESK_LOTS,
        maxLot: Math.max(row.maxLot, lots, DEFAULT_DESK_LOTS),
      };
    }),
  };
}

export function loadDesk(): DeskState {
  if (typeof window === "undefined") return seedDesk();
  const raw = window.localStorage.getItem(STORAGE_KEY);
  if (!raw) return seedDesk();
  const parsed = JSON.parse(raw) as Partial<PersistShape>;
  const fallback = seedDesk();
  if (!Array.isArray(parsed.accounts) || parsed.accounts.length === 0) {
    return fallback;
  }
  return migrateCopyLots(migrateSymbolMaps(migrateOperatorLogins({
    accounts: parsed.accounts,
    copySettings: parsed.copySettings ?? fallback.copySettings,
    masterId: parsed.masterId ?? fallback.masterId,
    blotter: parsed.blotter ?? [],
    positions: parsed.positions ?? [],
    quotes: mergeSeedQuotes(parsed.quotes ?? fallback.quotes),
    selectedAccountId: parsed.selectedAccountId ?? fallback.selectedAccountId,
    wsfLiveCopy: false,
    ftmoLiveMaster: false,
    fundednextLiveCopy: false,
    alphacapitalLiveCopy: false,
    fundingpipsLiveCopy: false,
    neomaaLiveCopy: false,
    fortradersLiveCopy: false,
    ftmoFollowTerminal: false,
  })));
}

export function saveDesk(state: DeskState): void {
  const payload: PersistShape = {
    accounts: state.accounts,
    copySettings: state.copySettings,
    masterId: state.masterId,
    blotter: state.blotter,
    positions: state.positions,
    quotes: state.quotes,
    selectedAccountId: state.selectedAccountId,
  };
  window.localStorage.setItem(STORAGE_KEY, JSON.stringify(payload));
}

export function clearDesk(): void {
  window.localStorage.removeItem(STORAGE_KEY);
}
