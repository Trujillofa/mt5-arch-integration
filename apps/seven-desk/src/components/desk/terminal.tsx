"use client";

import { useSyncExternalStore } from "react";
import { AccountStrip } from "@/components/desk/account-strip";
import { BlotterTable } from "@/components/desk/blotter-table";
import { CopyPanel } from "@/components/desk/copy-panel";
import { FlattenBar } from "@/components/desk/flatten-bar";
import { FtmoFollowRuntime } from "@/components/desk/ftmo-follow-runtime";
import { ExposurePanel, PositionsPanel } from "@/components/desk/positions-panel";
import { TradeTicket } from "@/components/desk/trade-ticket";
import { Button } from "@/components/ui/button";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useDesk } from "@/lib/desk-context";
import { FIRM_BY_ID } from "@/lib/firms";
import { formatMoney } from "@/lib/format";

let clientReady = false;
const readyListeners = new Set<() => void>();

function subscribeReady(listener: () => void) {
  readyListeners.add(listener);
  queueMicrotask(() => {
    if (!clientReady) {
      clientReady = true;
    }
    listener();
  });
  return () => {
    readyListeners.delete(listener);
  };
}

export function Terminal() {
  const { hydration, hydrateError, actionError, state, followObligations, setMaster, resetDemo } =
    useDesk();
  const mounted = useSyncExternalStore(subscribeReady, () => clientReady, () => false);
  const master = state.accounts.find((account) => account.id === state.masterId);
  const paperBooks = state.accounts.filter(
    (account) => account.status === "connected"
  ).length;
  const float = state.positions.reduce((sum, position) => sum + position.pnl, 0);

  return (
    <div className="flex min-h-dvh flex-col pb-[calc(7rem+env(safe-area-inset-bottom))]">
      <FtmoFollowRuntime />
      <header className="border-b border-foreground/10 bg-card/70 pt-[env(safe-area-inset-top)] backdrop-blur">
        <div className="mx-auto flex w-full flex-col gap-3 px-[max(1rem,env(safe-area-inset-left))] py-3 pr-[max(1rem,env(safe-area-inset-right))] md:flex-row md:items-center md:justify-between">
          <div className="flex items-center gap-3">
            <div className="flex size-8 items-center justify-center rounded-md bg-foreground text-background">
              <span className="font-mono text-xs font-bold">7D</span>
            </div>
            <div>
              <h1 className="font-heading text-sm font-semibold tracking-tight md:text-base">
                Seven Desk
              </h1>
              <p className="text-xs text-muted-foreground">
                Own-account copy terminal · paper adapters
              </p>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2 md:gap-3">
            <span className="rounded-md border border-emerald-500/30 bg-emerald-500/10 px-2 py-1 font-mono text-[11px] text-emerald-300">
              PAPER
            </span>
            <span className="hidden font-mono text-[11px] text-muted-foreground sm:inline">
              {paperBooks}/7 connected
            </span>
            <span className="hidden font-mono text-[11px] text-muted-foreground md:inline">
              float {float >= 0 ? "+" : ""}
              {float.toFixed(2)}
            </span>
            <div className="flex items-center gap-2">
              <span className="text-[11px] tracking-wide text-muted-foreground uppercase">
                Master
              </span>
              {mounted ? (
                <Select
                  value={state.masterId}
                  onValueChange={(value) => setMaster(String(value))}
                >
                  <SelectTrigger className="h-8 min-w-[180px]" size="sm">
                    <SelectValue>
                      {master
                        ? `${FIRM_BY_ID[master.firmId].name} · ${master.login}`
                        : "Select master"}
                    </SelectValue>
                  </SelectTrigger>
                  <SelectContent>
                    {state.accounts.map((account) => (
                      <SelectItem key={account.id} value={account.id}>
                        {FIRM_BY_ID[account.firmId].name} · {account.login}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              ) : (
                <span className="inline-flex h-8 min-w-[180px] items-center rounded-md border border-input px-2.5 font-mono text-xs">
                  {master
                    ? `${FIRM_BY_ID[master.firmId].name} · ${master.login}`
                    : "Select master"}
                </span>
              )}
            </div>
            <Button type="button" variant="outline" size="sm" onClick={resetDemo}>
              Reset demo
            </Button>
          </div>
        </div>
      </header>

      <main className="mx-auto flex w-full flex-1 flex-col gap-4 px-[max(1rem,env(safe-area-inset-left))] py-4 pr-[max(1rem,env(safe-area-inset-right))] pb-[max(1rem,env(safe-area-inset-bottom))]">
        {hydrateError ? (
          <div className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-sm text-amber-200">
            {hydrateError}
          </div>
        ) : null}

        {actionError ? (
          <div className="rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-sm text-rose-200">
            {actionError}
          </div>
        ) : null}

        {followObligations.length > 0 ? (
          <div className="rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-sm text-amber-100">
            <p className="font-medium">
              FTMO follow reconciliation pending ({followObligations.length})
            </p>
            <ul className="mt-1 space-y-0.5 font-mono text-xs">
              {followObligations.map((row) => (
                <li key={row.key}>
                  {row.kind} · {row.symbol} · {row.broker}
                  {row.ticket != null ? ` #${row.ticket}` : ""} · {row.status}
                  {row.reason ? ` — ${row.reason}` : ""}
                </li>
              ))}
            </ul>
          </div>
        ) : null}

        {hydration === "error" && !hydrateError ? (
          <div className="rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-sm text-rose-200">
            Desk failed to load. Reset the demo book to continue.
          </div>
        ) : null}

        <section className="space-y-2">
          <div className="flex items-end justify-between">
            <h2 className="text-[11px] font-medium tracking-wide text-muted-foreground uppercase">
              Accounts
            </h2>
            {master ? (
              <p className="font-mono text-[11px] text-muted-foreground">
                Master equity {formatMoney(master.equity)}
              </p>
            ) : null}
          </div>
          <AccountStrip />
        </section>

        <section className="grid gap-4 lg:grid-cols-2">
          <TradeTicket />
          <CopyPanel />
        </section>

        <section className="overflow-hidden rounded-xl bg-card ring-1 ring-foreground/10">
          <Tabs defaultValue="blotter">
            <div className="flex items-center justify-between gap-3 border-b px-3 pt-2">
              <TabsList variant="line" className="w-full justify-start md:w-auto">
                <TabsTrigger value="blotter">Blotter</TabsTrigger>
                <TabsTrigger value="positions">Positions</TabsTrigger>
                <TabsTrigger value="exposure">Exposure</TabsTrigger>
              </TabsList>
            </div>
            <TabsContent value="blotter">
              <BlotterTable />
            </TabsContent>
            <TabsContent value="positions">
              <PositionsPanel />
            </TabsContent>
            <TabsContent value="exposure">
              <ExposurePanel />
            </TabsContent>
          </Tabs>
        </section>
      </main>
      <FlattenBar />
    </div>
  );
}
