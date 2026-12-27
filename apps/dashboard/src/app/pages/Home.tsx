import NumberFlow from "@number-flow/react";
import { useRef } from "react";
import { Link, useNavigate } from "react-router-dom";

import { useMe, useOperations, usePending, useTokens } from "@/lib/data";
import { amount, num, until, USDC, XLM_SAC } from "@/lib/format";
import { Section, Skeleton } from "@/ui/kit";

import { Harbour } from "../Harbour";
import { OperationList } from "../OperationList";

const more = "text-[15px] font-[600] text-ink-2 underline-offset-4 hover:text-ink hover:underline";

export function Home() {
  const me = useMe().data;
  const pending = usePending();
  const ops = useOperations(undefined, 30);
  const tokens = useTokens().data;
  const go = useNavigate();
  const open = pending.data ?? [];
  const down = me?.grant?.status === "active";
  const list = ops.data?.pages.flatMap((p) => p.items) ?? [];

  // when a boat leaves the list, its operation says whether it passed or was turned away
  const seen = useRef(new Map<string, string>());
  open.forEach((a) => seen.current.set(a.id, a.operationId));
  const fate = (id: string) => {
    const op = list.find((o) => o.id === seen.current.get(id));
    return op && ["rejected", "expired", "denied", "failed"].includes(op.status) ? "gone" : "passed";
  };

  const usdc = me?.balances?.classic.find((b) => b.asset === USDC.sac)?.amount ?? null;
  const n = open.length;
  const line = pending.isPending ? "Looking at the harbour" : n ? `${n === 1 ? "One request is" : `${n} requests are`} waiting for you` : down ? "The chain is down" : "Nothing is waiting";
  const sub = pending.isPending ? "" : n ? "Nothing moves until you sign." : down ? `Requests inside your rules pass on their own for ${until(me!.grant!.expiresAt)} more.` : tokens?.some((t) => t.status === "active") ? "When an assistant asks for something, its boat stops here." : "Connect an assistant and its first request will stop here.";

  return (
    <>
      <Harbour open={open} down={down} fate={fate} onPick={(id) => go(`/approvals/${id}`)} className="mt-1 h-[clamp(330px,46svh,470px)]">
        <div className="pointer-events-none absolute inset-x-0 top-0 p-5 sm:p-7">
          <h1 className="font-display text-[clamp(26px,3.3vw,44px)] leading-[1.02] font-[740] tracking-[-0.03em]">{line}</h1>
          <p className="mt-2 max-w-[30em] text-[16px] font-[530]">{sub}</p>
        </div>
      </Harbour>

      <div className="mt-10 grid gap-x-14 gap-y-10 lg:grid-cols-[minmax(0,1fr)_320px]">
        <Section
          title="Latest"
          action={
            <Link to="/activity" className={more}>
              All activity
            </Link>
          }
        >
          {ops.isPending ? <Skeleton className="h-64" /> : <OperationList items={list.slice(0, 6)} empty="Every request will be listed here, the ones your rules turned back included." />}
        </Section>

        <div className="space-y-10">
          <Section
            title="Balance"
            action={
              <Link to="/wallet" className={more}>
                Wallet
              </Link>
            }
          >
            {me ? (
              <dl className="space-y-1">
                <Money code="USDC" value={num(usdc)} />
                <Money code="XLM" value={num(me.balances?.xlm)} />
              </dl>
            ) : (
              <Skeleton className="h-24" />
            )}
          </Section>
          <Section
            title="Your caps"
            action={
              <Link to="/rules" className={more}>
                Rules
              </Link>
            }
          >
            {me?.policy ? (
              <dl className="text-[15.5px]">
                {[
                  { id: USDC.sac, code: "USDC" },
                  { id: XLM_SAC, code: "XLM" },
                ].map(({ id, code }) => (
                  <div key={id} className="flex justify-between gap-4 border-b border-line py-2.5 last:border-0">
                    <dt className="font-[600]">{code}</dt>
                    <dd className="text-right text-ink-2">
                      {me.policy!.policy.perCall[id] ? `${amount(me.policy!.policy.perCall[id])} a call, ${amount(me.policy!.policy.daily[id])} a day` : "No cap set"}
                    </dd>
                  </div>
                ))}
              </dl>
            ) : (
              <Skeleton className="h-20" />
            )}
          </Section>
        </div>
      </div>
    </>
  );
}

function Money({ code, value }: { code: string; value: number }) {
  return (
    <div className="flex items-baseline gap-2">
      <dd className="order-1 font-display text-[34px] leading-[1.15] font-[720] tracking-[-0.03em]">
        <NumberFlow locales="en-US" value={value} format={{ maximumFractionDigits: 2 }} />
      </dd>
      <dt className="order-2 text-[16px] font-[600] text-ink-2">{code}</dt>
    </div>
  );
}
