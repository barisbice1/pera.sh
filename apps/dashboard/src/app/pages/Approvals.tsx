import { ArrowLeft, CaretDown } from "@phosphor-icons/react";
import { AnimatePresence, motion } from "motion/react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link, useParams } from "react-router-dom";

import type { Approval } from "@/lib/api";
import { isOpen, useAnswered, useApproval, useMe, usePending } from "@/lib/data";
import { ago, amount, assetCode, ruleWords, short, TOOL_NAME, until } from "@/lib/format";
import { cn } from "@/lib/utils";
import { buttonClass } from "@/ui/Button";
import { more, Page, PageHead, Skeleton } from "@/ui/kit";

import { useApprove, type Stage } from "../approve";
import { ChainLine } from "../ChainLine";
import { Harbour } from "../Harbour";
import { Turner } from "../OperationList";
import { RequestSlip, SLIP } from "../Slip";
import { useFit, usePager } from "../useFit";
import { useNow } from "../useNow";

export function Approvals() {
  const { data, isPending } = usePending();
  const answered = useAnswered().data;
  const now = useNow(5000);
  const p = usePager(data ?? NONE, { row: SLIP, first: 10 });
  const [fit, rows] = useFit(62, 6);
  const room = p.page === p.last && p.items.length < p.rows;
  return (
    <Page>
      <PageHead title="Approvals" lead="Requests that passed your rules and now need your signature. Each one waits 30 minutes, then goes away by itself.">
        <Turner p={p} back="Earlier requests" on="More requests" className="panel shrink-0 px-1 py-0.5 max-lg:hidden" />
      </PageHead>
      <div className="grid min-h-0 flex-1 grid-cols-1 gap-4 lg:grid-cols-[minmax(0,1fr)_320px] lg:gap-5 xl:grid-cols-[minmax(0,1fr)_350px]">
        <div ref={p.fit} className="min-h-0 lg:[--fit:1]">
          {isPending ? (
            <Skeleton className="h-40" />
          ) : !data?.length ? (
            <section className="panel flex h-full flex-col items-center justify-center px-6 py-12 text-center">
              <ChainLine down={false} className="max-w-[300px]" />
              <p className="mt-7 font-display text-[26px] leading-[1.1] font-[740] tracking-[-0.025em]">Nothing is waiting for you</p>
              <p className="mt-2 max-w-[30em] text-[16px] text-pretty text-ink-2">When an assistant asks for something, it lands here. Nothing leaves your wallet in the meantime.</p>
              <a href="/docs/tools" target="_blank" className={buttonClass("line", "mt-6")}>
                What an assistant can ask for
              </a>
            </section>
          ) : (
            <div className="flex h-full flex-col gap-4">
              <ul className="grid gap-4">
                <AnimatePresence initial={false} mode="popLayout">
                  {p.items.map((a) => (
                    <motion.li key={a.id} layout exit={{ opacity: 0, x: 60 }}>
                      <RequestSlip a={a} now={now} />
                    </motion.li>
                  ))}
                </AnimatePresence>
              </ul>
              {room && (
                <div className="grid min-h-0 flex-1 place-content-center justify-items-center gap-3 overflow-clip rounded-[16px] border-[1.5px] border-dashed border-line-strong text-center max-lg:hidden">
                  <ChainLine down={false} className="w-[200px]" />
                  <p className="text-[15.5px] text-ink-2">Nothing else is waiting</p>
                </div>
              )}
            </div>
          )}
        </div>
        <section className="panel flex min-h-0 flex-col overflow-clip">
          <header className="flex h-13 shrink-0 items-center justify-between gap-3 border-b border-line px-5 sm:px-6">
            <h2 className="text-[17px] font-[680] tracking-[-0.01em]">Answered lately</h2>
            <Link to="/activity" className={more}>
              All activity
            </Link>
          </header>
          <div ref={fit} className="min-h-0 flex-1 lg:[--fit:1]">
            {!answered ? (
              <Skeleton className="m-5 h-40" />
            ) : !answered.length ? (
              <p className="px-5 py-6 text-[15.5px] text-ink-2 sm:px-6">What you sign or reject will be listed here.</p>
            ) : (
              <ul className="divide-y divide-line">
                {answered.slice(0, rows).map((a) => (
                  <li key={a.id}>
                    <Link to={`/approvals/${a.id}`} className="flex h-[61px] flex-col justify-center px-5 transition-colors hover:bg-sunk sm:px-6">
                      <span className="block truncate text-[15.5px] leading-snug font-[620]">{a.card.title}</span>
                      <span className="mt-0.5 flex justify-between gap-4 text-[14.5px] leading-snug text-ink-2">
                        <span className="truncate">{SHORT[a.status]}</span>
                        <span className="shrink-0 text-ink-3">{ago(a.decidedAt ?? a.createdAt, now)}</span>
                      </span>
                    </Link>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </section>
      </div>
    </Page>
  );
}

const NONE: Approval[] = [];

const SHORT: Partial<Record<Approval["status"], string>> = {
  succeeded: "You approved it",
  rejected: "You rejected it",
  expired: "Ran out of time",
  denied: "Turned back by your rules",
  failed: "Did not go through",
  unknown: "Outcome not known yet",
};

const DOING: Record<Exclude<Stage, "idle">, string> = {
  checking: "Checking it once more",
  signing: "Waiting for your signature",
  sending: "Sending it",
  rejecting: "Turning it back",
};

const LOOK: Partial<Record<Approval["status"], { title: string; text: string }>> = {
  succeeded: { title: "Passed.", text: "You signed it and it went through." },
  rejected: { title: "Turned back.", text: "You rejected it. Nothing was signed and nothing moved." },
  expired: { title: "Out of time.", text: "Nobody signed within 30 minutes, so the request is gone. The assistant can ask again." },
  denied: { title: "Turned back by your rules.", text: "When pera checked it again, it no longer fit your rules." },
  failed: { title: "It did not go through.", text: "pera could not complete it." },
  unknown: { title: "Not sure yet.", text: "It was sent, but no answer came back. pera keeps checking and counts it as spent until it knows." },
};

const STEP: Record<string, string> = { approve: "allow the bridge to take the amount", burn: "send it across", payment: "pay", swap: "swap" };

export function ApprovalPage() {
  const { id = "" } = useParams();
  return <OneApproval key={id} id={id} />;
}

function OneApproval({ id }: { id: string }) {
  const q = useApproval(id);
  const me = useMe().data;
  const a = q.data;
  const now = useNow();
  const { stage, error, busyWith, changed, approve, reject } = useApprove(a, me?.wallet.address);
  const [folding, setFolding] = useState(false);
  const was = useRef<string | null>(null);
  const status = a?.status;

  // the sheet folds only when its fate is decided while you are looking at it
  useEffect(() => {
    if (!status) return;
    const before = was.current;
    was.current = status;
    if (!before || !OPEN.has(before) || OPEN.has(status) || matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    setFolding(true);
    const t = window.setTimeout(() => setFolding(false), 820);
    return () => {
      window.clearTimeout(t);
      setFolding(false);
    };
  }, [status]);

  const held = !!a && (isOpen(a) || folding || a.status === "unknown");
  const boats = useMemo(() => (held && a ? [a] : []), [held, a]);
  const fate = useCallback(() => (status === "succeeded" ? ("passed" as const) : ("gone" as const)), [status]);

  if (q.isPending) return <Skeleton className="mt-1 h-[calc(100svh-3.5rem)] rounded-[18px]" />;
  if (!a)
    return (
      <PageHead title="No such request" lead="It may belong to another wallet, or it was cleared.">
        <Link to="/approvals" className={buttonClass("line")}>
          See approvals
        </Link>
      </PageHead>
    );

  const open = isOpen(a);
  const busy = stage !== "idle";
  const steps = a.card.steps.length;
  const end = LOOK[a.status];
  return (
    // the water stays put while the sheet on it scrolls
    <div className="-mx-2 grid sm:mx-0 [&>*]:col-start-1 [&>*]:row-start-1">
      <Harbour single open={boats} down={me?.grant?.status === "active"} fate={fate} className="sticky top-3 h-[calc(100svh-6.5rem)] self-start lg:top-7 lg:h-[calc(100svh-3.5rem)]" />
      {open || folding ? (
        <div className="z-10 flex min-h-[calc(100svh-6.5rem)] flex-col items-center px-3 pt-3 pb-8 sm:px-6 lg:h-[calc(100svh-3.5rem)] lg:min-h-[560px] lg:pb-6">
          <Link to="/approvals" className="mb-3 inline-flex items-center gap-2 self-start rounded-[8px] px-2 py-1.5 text-[15px] font-[620] sm:-ml-2">
            <ArrowLeft className="size-4" /> Approvals
          </Link>
          <Sheet a={a} className={cn("sheet-fold my-auto w-full max-w-[580px] lg:max-w-[980px]", folding && "is-boat")}>
            <div className="mt-7 lg:mt-auto lg:pt-7">
              {changed && <p className="mb-4 border-l-[3px] border-[#b93a24] pl-3 text-[15.5px] leading-snug font-[600]">This request changed since you opened it. Read it again before you sign.</p>}
              {steps > 1 && (
                <p className="mb-3 text-[15px] text-paper-2">
                  Takes {steps} signatures: first {STEP[a.card.steps[0]!] ?? a.card.steps[0]}, then {STEP[a.card.steps[1]!] ?? a.card.steps[1]}. {a.step > 0 ? `${a.step} of ${steps} done.` : ""}
                </p>
              )}
              <div className="grid grid-cols-[auto_1fr] gap-2.5 sm:grid-cols-2 sm:gap-3">
                <button type="button" disabled={busy || a.step > 0} onClick={() => void reject()} className="h-13 rounded-[10px] border border-paper-line px-5 text-[16px] font-[640] transition-colors hover:border-paper-ink disabled:opacity-45">
                  Reject
                </button>
                <button type="button" disabled={busy} onClick={() => void approve()} className="h-13 rounded-[10px] bg-[#0a6670] px-2 text-[16px] font-[640] text-white transition-colors hover:bg-[#085058] disabled:bg-[#0a6670]/75">
                  {busy ? DOING[stage] : a.step > 0 ? "Sign the next step" : "Approve and sign"}
                </button>
              </div>
              {error && (
                <p role="alert" className="mt-4 text-[15px] leading-snug font-[600] text-[#a5301c]">
                  {error}{" "}
                  {busyWith && (
                    <Link to={`/approvals/${busyWith}`} className="underline underline-offset-4">
                      Open that one
                    </Link>
                  )}
                </p>
              )}
              <p className="mt-4 text-[14.5px] text-paper-2">This request goes away in {until(a.expiresAt, now)}.</p>
            </div>
          </Sheet>
        </div>
      ) : (
        <motion.div
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          transition={{ duration: 0.6 }}
          className="z-10 flex min-h-[calc(100svh-6.5rem)] flex-col justify-between gap-10 p-5 sm:p-8 lg:h-[calc(100svh-3.5rem)] lg:min-h-[560px]"
        >
          <div>
            <h1 className="font-display text-[clamp(38px,6vw,68px)] leading-[0.98] font-[740] tracking-[-0.035em]">{end?.title}</h1>
            <p className="mt-3 max-w-[27em] text-[18px] leading-[1.45] font-[540] text-pretty">{end?.text}</p>
            {a.result?.error?.message && <p className="mt-2 max-w-[32em] text-[16px] font-[600]">{a.result.error.message}</p>}
          </div>
          <div className="w-full max-w-[580px] rounded-[20px] bg-paper p-5 text-paper-ink sm:p-7">
            <dl className="border-t border-paper-line text-[16px]">
              <PaperLine k="Request" v={a.card.title} />
              <PaperLine k="Its reason" v={`“${a.card.reason}”`} />
              {a.result?.tx_hashes?.map((h, i) => (
                <PaperLine key={h} k={a.result!.tx_hashes!.length > 1 ? `Transaction ${i + 1}` : "Transaction"} v={short(h, 8)} href={a.result?.explorer?.find((x) => x.includes(h)) ?? a.result?.explorer?.[i]} />
              ))}
            </dl>
            <div className="mt-5 flex flex-wrap gap-x-6 gap-y-2 text-[16px] font-[640]">
              <Link to="/home" className="underline underline-offset-4">
                Back to the harbour
              </Link>
              <Link to="/activity" className="underline underline-offset-4">
                All activity
              </Link>
            </div>
          </div>
        </motion.div>
      )}
    </div>
  );
}

const OPEN = new Set(["pending", "preparing", "awaiting_signature", "submitting"]);

/** The unfolded request. Same paper as on the landing page: on the left what is asked and your
 *  answer, on the right everything pera found in it. On a phone the two follow each other. */
function Sheet({ a, children, className }: { a: Approval; children: React.ReactNode; className?: string }) {
  const [all, setAll] = useState(false);
  const c = a.card;
  const out = Object.entries(c.outflows).sort((x, y) => (assetCode(x[0]) === "XLM" ? 1 : 0) - (assetCode(y[0]) === "XLM" ? 1 : 0));
  const to =
    c.facts.tool === "pay"
      ? c.facts.host
      : c.facts.tool === "swap"
        ? "Back to your own wallet"
        : (c.items.find((i) => i.label === "Destination" || i.label === "Contract" || i.label === "To")?.value ?? (c.recipients[0] ? short(c.recipients[0], 6) : "Nobody"));
  return (
    <article className={cn("grid rounded-[20px] bg-paper text-paper-ink max-lg:p-6 max-lg:sm:p-9 lg:max-h-[calc(100%-56px)] lg:min-h-[420px] lg:grid-cols-[minmax(0,1fr)_minmax(0,1.02fr)] lg:grid-rows-[auto_minmax(0,1fr)]", className)}>
      <div className="lg:px-9 lg:pt-8">
        <p className="text-[16px] font-[560] text-paper-2">An assistant asks to</p>
        <h1 className="mt-1 font-display text-[clamp(27px,5vw,38px)] leading-[1.05] font-[740] tracking-[-0.03em] [overflow-wrap:anywhere] lg:text-[34px]">{c.title}</h1>
        <p className="mt-6 text-[15px] text-paper-2">Its reason, word for word</p>
        <p className="text-[18px] leading-[1.45] font-[520] text-pretty">“{c.reason}”</p>
        {c.warnings.map((w) => (
          <p key={w} className="mt-4 border-l-[3px] border-[#b93a24] pl-3 text-[15.5px] leading-snug font-[600]">
            {w}
          </p>
        ))}
      </div>
      <div className="min-h-0 max-lg:mt-6 lg:col-start-2 lg:row-span-2 lg:row-start-1 lg:overflow-y-auto lg:border-l lg:border-paper-line lg:px-9 lg:pt-5 lg:pb-8">
        <dl className="text-[16px] max-lg:border-t max-lg:border-paper-line">
          <PaperLine k="Leaves your wallet" v={out.length ? out.map(([id, n]) => `${amount(n)} ${assetCode(id)}`).join(" and ") : "Nothing"} />
          <PaperLine k="Goes to" v={to} />
          <PaperLine k="Why you are asked" v={ruleWords(c.rule, c.ruleText)} />
        </dl>
        <button type="button" onClick={() => setAll((x) => !x)} aria-expanded={all} className="mt-4 inline-flex items-center gap-2 text-[15px] font-[620]">
          Everything pera found in it <CaretDown weight="bold" className={cn("size-4 transition-transform duration-300", all && "rotate-180")} />
        </button>
        <div className={cn("grid transition-[grid-template-rows] duration-400 ease-out-soft", all ? "grid-rows-[1fr]" : "grid-rows-[0fr]")}>
          <dl className="min-h-0 overflow-hidden text-[14.5px]">
            <div className="h-3" />
            {[{ label: "Tool", value: TOOL_NAME[a.tool] }, ...c.items].map((i, k) => (
              <PaperLine key={k} k={i.label} v={i.value} href={"href" in i ? i.href : undefined} small />
            ))}
          </dl>
        </div>
      </div>
      <div className="flex flex-col justify-end lg:px-9 lg:pb-8">{children}</div>
    </article>
  );
}

function PaperLine({ k, v, href, small }: { k: string; v: string; href?: string; small?: boolean }) {
  return (
    <div className={cn("grid gap-x-4 border-b border-paper-line sm:grid-cols-[150px_minmax(0,1fr)]", small ? "py-2" : "py-3")}>
      <dt className="text-paper-2">{k}</dt>
      <dd className={cn("[overflow-wrap:anywhere]", small ? "font-[540]" : "font-[620]")}>
        {href ? (
          <a href={href} target="_blank" rel="noreferrer" className="underline decoration-1 underline-offset-[3px]">
            {v}
          </a>
        ) : (
          v
        )}
      </dd>
    </div>
  );
}

