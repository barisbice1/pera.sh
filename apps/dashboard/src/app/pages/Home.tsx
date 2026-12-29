import NumberFlow from "@number-flow/react";
import { ArrowRight, Check, Plus } from "@phosphor-icons/react";
import { useRef } from "react";
import { Link, useNavigate } from "react-router-dom";

import { AgentLogo, markOf } from "@/brand/agents";
import type { AgentToken } from "@/lib/api";
import { useMe, useOperations, usePending, useTokens } from "@/lib/data";
import { ago, amount, ASSETS, num, until, USDC } from "@/lib/format";
import { cn } from "@/lib/utils";
import { more, Panel, Skeleton } from "@/ui/kit";

import { Harbour } from "../Harbour";
import { OperationRows, Turner, usePages } from "../OperationList";
import { RequestSlip } from "../Slip";
import { useFit } from "../useFit";
import { useNow } from "../useNow";

export function Home() {
  const me = useMe().data;
  const pending = usePending();
  const ops = useOperations();
  const pages = usePages(undefined, 58, 4);
  const [fit, seats] = useFit(60, 4);
  const tokens = useTokens().data;
  const go = useNavigate();
  const now = useNow(5000);
  const open = pending.data ?? [];
  const down = me?.grant?.status === "active";
  const list = ops.data?.pages.flatMap((p) => p.items) ?? [];
  const active = tokens?.filter((t) => t.status === "active") ?? [];

  // when a boat leaves the list, its operation says whether it passed or was turned away
  const seen = useRef(new Map<string, string>());
  open.forEach((a) => seen.current.set(a.id, a.operationId));
  const fate = (id: string) => {
    const op = list.find((o) => o.id === seen.current.get(id));
    return op && ["rejected", "expired", "denied", "failed"].includes(op.status) ? "gone" : "passed";
  };

  const usdc = me?.balances?.classic.find((b) => b.asset === USDC.sac);
  const n = open.length;
  const line = pending.isPending ? "Looking at the harbour" : n ? `${n === 1 ? "One request is" : `${n} requests are`} waiting for you` : down ? "The chain is down" : "Nothing is waiting";
  const sub = pending.isPending ? "" : n ? "Nothing moves until you sign." : down ? `Requests inside your rules pass on their own for ${until(me!.grant!.expiresAt)} more.` : active.length ? "When an assistant asks for something, its boat stops here." : "Connect an assistant and its first request will stop here.";
  const steps = [
    { done: !!me?.balances?.exists, text: "Get test XLM for the fees", to: "/wallet" },
    { done: !!usdc, text: "Agree to hold USDC", to: "/wallet" },
    { done: num(usdc?.amount) > 0, text: "Get test USDC", to: "/wallet" },
    { done: active.length > 0, text: "Connect an assistant", to: "/assistants" },
  ];
  const ready = !me || !tokens || steps.every((s) => s.done);

  return (
    <div className="grid gap-4 lg:h-[calc(100svh-56px)] lg:min-h-[560px] lg:grid-cols-[minmax(0,1fr)_330px] lg:gap-5 xl:grid-cols-[minmax(0,1fr)_350px]">
      <div className="flex min-h-0 min-w-0 flex-col gap-4 lg:gap-5">
        <Harbour open={open} down={down} fate={fate} onPick={(id) => go(`/approvals/${id}`)} className="h-[clamp(330px,46svh,470px)] rounded-[16px] lg:h-auto lg:min-h-0 lg:flex-[1.08]">
          <div data-words className="pointer-events-none absolute inset-x-0 top-0 p-5 sm:p-7">
            <h1 className="font-display text-[clamp(26px,min(2.5vw,5svh),42px)] leading-[1.02] font-[740] tracking-[-0.03em]">{line}</h1>
            <p className="mt-2 max-w-[30em] text-[16px] font-[530] lg:[@media(max-height:780px)]:hidden">{sub}</p>
          </div>
        </Harbour>
        {open[0] && (
          <div className="lg:hidden">
            <RequestSlip a={open[0]} now={now} />
          </div>
        )}
        <section className="panel flex min-h-0 flex-col overflow-clip lg:flex-1">
          <header className="flex h-13 shrink-0 items-center gap-3 border-b border-line px-5 sm:px-6 lg:pr-3">
            <h2 className="mr-auto text-[17px] font-[680] tracking-[-0.01em]">Latest requests</h2>
            <Link to="/activity" className={cn(more, "lg:max-xl:hidden")}>
              All activity
            </Link>
            <Turner p={pages} className="max-lg:hidden" />
          </header>
          <div className="min-h-0 flex-1">
            <OperationRows p={pages} empty="Every request will be listed here, the ones your rules turned back included." />
          </div>
        </section>
      </div>

      <div className="flex min-h-0 min-w-0 flex-col gap-4 lg:gap-5">
        {open[0] && (
          <div className="max-lg:hidden">
            <RequestSlip a={open[0]} now={now} compact />
          </div>
        )}
        {!ready && !open[0] && (
          <Panel title="Before the first boat" flush className="shrink-0">
            <ol className="divide-y divide-line">
              {steps.map((s, i) => (
                <li key={s.text}>
                  <Link to={s.to} className={cn("flex items-center gap-3.5 px-5 py-2.5 text-[15.5px] font-[600] transition-colors hover:bg-sunk sm:px-6", s.done && "text-ink-3")}>
                    <span className="w-4 font-display font-[740]">{s.done ? <Check weight="bold" className="size-4" /> : i + 1}</span>
                    {s.text}
                    {!s.done && <ArrowRight className="ml-auto size-4 text-ink-3" />}
                  </Link>
                </li>
              ))}
            </ol>
          </Panel>
        )}
        <Panel
          title="Wallet"
          flush
          className="shrink-0"
          action={
            <Link to="/wallet" className={more}>
              Open
            </Link>
          }
        >
          {me ? (
            <dl className="divide-y divide-line">
              {ASSETS.map(({ id, code }) => (
                <div key={id} className="flex items-center justify-between gap-3 px-5 py-3 sm:px-6">
                  <dt>
                    <span className="block text-[16px] leading-snug font-[640]">{code}</span>
                    <Link to="/rules" className="block text-[14.5px] leading-snug text-ink-2 underline-offset-4 hover:underline">
                      {me.policy?.policy.perCall[id] ? `Cap ${amount(me.policy.policy.perCall[id])}, ${amount(me.policy.policy.daily[id])} a day` : "No cap set"}
                    </Link>
                  </dt>
                  <dd className="font-display text-[28px] leading-none font-[720] tracking-[-0.03em]">
                    <NumberFlow locales="en-US" value={num(code === "XLM" ? me.balances?.xlm : usdc?.amount)} format={{ maximumFractionDigits: 2 }} />
                  </dd>
                </div>
              ))}
            </dl>
          ) : (
            <Skeleton className="m-5 h-24" />
          )}
        </Panel>
        <section className="panel flex min-h-0 flex-col overflow-clip lg:flex-1">
          <header className="flex h-13 shrink-0 items-center justify-between gap-3 border-b border-line px-5 sm:px-6">
            <h2 className="text-[17px] font-[680] tracking-[-0.01em]">Assistants</h2>
            {active.length > 0 && (
              <Link to="/assistants" className={more}>
                All
              </Link>
            )}
          </header>
          <div ref={fit} className="min-h-0 flex-1 lg:[--fit:1]">
            {active.length || !tokens ? (
              <ul className="divide-y divide-line">
                {active.slice(0, seats).map((t) => (
                  <Asker key={t.id} t={t} />
                ))}
              </ul>
            ) : (
              <p className="px-5 py-5 text-[15.5px] text-ink-2 sm:px-6">Nobody can ask for anything yet.</p>
            )}
          </div>
          <Link to="/assistants" className="flex h-12 shrink-0 items-center gap-2 border-t border-line px-5 text-[15px] font-[620] text-action transition-colors hover:bg-sunk sm:px-6">
            <Plus weight="bold" className="size-4" /> {active.length ? "Connect another" : "Connect one"}
          </Link>
        </section>
      </div>
    </div>
  );
}

function Asker({ t }: { t: AgentToken }) {
  return (
    <li className="flex h-[60px] items-center gap-3.5 px-5 sm:px-6">
      {markOf(t.name) ? <AgentLogo name={t.name} className="size-[26px] shrink-0" /> : <span className="grid size-[26px] shrink-0 place-items-center font-display text-[20px] font-[740]">{t.name[0]?.toUpperCase()}</span>}
      <span className="min-w-0">
        <span className="block truncate text-[15.5px] leading-snug font-[640]">{t.name}</span>
        <span className="block text-[14.5px] leading-snug text-ink-2">{t.lastUsedAt ? `Last asked ${ago(t.lastUsedAt)}` : "Has not asked yet"}</span>
      </span>
    </li>
  );
}
