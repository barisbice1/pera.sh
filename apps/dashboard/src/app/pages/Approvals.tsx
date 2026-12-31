import { ArrowLeft, CaretDown } from "@phosphor-icons/react";
import { AnimatePresence, motion, useIsPresent, usePresenceData, useReducedMotion } from "motion/react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";

import { moneyIn, RequestMark } from "@/brand/coins";
import { Stamp } from "@/brand/Stamp";
import type { Approval } from "@/lib/api";
import { isOpen, useAnswered, useApproval, useMe, usePending } from "@/lib/data";
import { ago, amount, assetCode, clock, day, ruleWords, short, titleOf, TOOL_NAME, until } from "@/lib/format";
import { cn } from "@/lib/utils";
import { buttonClass } from "@/ui/Button";
import { more, Page, PageHead, Skeleton } from "@/ui/kit";

import { useApprove, type Stage } from "../approve";
import { ChainLine } from "../ChainLine";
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
            <ul className="grid gap-4">
              <AnimatePresence initial={false} mode="popLayout">
                {p.items.map((a) => (
                  <motion.li key={a.id} layout exit={{ opacity: 0, x: 60 }}>
                    <RequestSlip a={a} now={now} />
                  </motion.li>
                ))}
              </AnimatePresence>
            </ul>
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
                    <Link to={`/approvals/${a.id}`} className="flex h-[61px] items-center gap-3 px-5 transition-colors hover:bg-sunk">
                      <RequestMark tool={a.tool} outflows={a.card.outflows} className="size-8" />
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-[15.5px] leading-snug font-[620]">{titleOf(a.card)}</span>
                        <span className="mt-0.5 flex justify-between gap-4 text-[14.5px] leading-snug text-ink-2">
                          <span className="truncate">{SHORT[a.status]}</span>
                          <span className="shrink-0 text-ink-3">{ago(a.decidedAt ?? a.createdAt, now)}</span>
                        </span>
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

/** How long a signed sheet stays, in seconds, for the stamp to come down and be seen. */
const STAMPED = 0.8;

/** How a sheet comes and goes: up from under the one before it, and off to the side you answered to. */
const DEAL = {
  in: (way: number) => ({ opacity: way ? 1 : 0, y: way ? 9 : 0, scale: way ? 0.98 : 1 }),
  rest: { opacity: 1, x: 0, y: 0, scale: 1, rotate: 0, transition: { duration: 0.45, ease: [0.22, 1, 0.36, 1] as const } },
  out: (way: number) => {
    if (!way) return { opacity: 0, transition: { duration: 0.16 } };
    const delay = way > 0 ? STAMPED : 0;
    return { opacity: 0, x: `${way * 62}%`, y: 26, rotate: way * 7, transition: { delay, duration: 0.46, ease: [0.4, 0, 0.7, 0.4] as const, opacity: { duration: 0.2, delay: delay + 0.26 } } };
  },
};

/**
 * The requests that wait, as a pile of paper with one on top. Answer it and it leaves, to the right
 * when you signed and to the left when you did not, and the next one is there. Only a click answers:
 * a sheet cannot be flung, because a signature should never be a slip of the hand.
 */
export function ApprovalPage() {
  const { id = "" } = useParams();
  const go = useNavigate();
  const q = useApproval(id);
  const pile = usePending().data ?? NONE;
  const still = useReducedMotion();
  const a = q.data ?? pile.find((x) => x.id === id);
  const [before, setBefore] = useState<Approval | null>(null);
  const lay = useRef<string | null>(null);
  const way = useRef(0);

  const open = !!a && isOpen(a);
  const at = pile.findIndex((x) => x.id === id);
  const next = (at >= 0 ? pile[at + 1] : undefined) ?? pile.find((x) => x.id !== id);
  // answered while it lay here, not opened from a list later on
  const answered = !!a && lay.current === id && (a.status === "succeeded" || a.status === "rejected");
  // the last one signed does not leave: it stays where it is and gets its stamp
  if (answered) way.current = a.status === "rejected" ? -1 : next ? 1 : 0;
  const turning = answered && !!next;
  const top = turning ? next : a;

  useLayoutEffect(() => {
    if (open) lay.current = id;
  }, [open, id]);
  useLayoutEffect(() => {
    if (answered) window.scrollTo({ top: 0 });
  }, [answered]);
  useLayoutEffect(() => {
    if (!turning) return;
    setBefore(a);
    go(`/approvals/${next.id}`, { replace: true });
  }, [turning, a, next, go]);

  if (!top)
    return q.isPending ? (
      <Skeleton className="mt-1 h-[calc(100svh-3.5rem)]" />
    ) : (
      <PageHead title="No such request" lead="It may belong to another wallet, or it was cleared.">
        <Link to="/approvals" className={buttonClass("line")}>
          See approvals
        </Link>
      </PageHead>
    );

  const waits = isOpen(top);
  const under = waits ? Math.min(2, pile.filter((x) => x.id !== top.id).length) : 0;
  const place = Math.max(0, pile.findIndex((x) => x.id === top.id));
  return (
    <Page>
      <div className="flex h-10 shrink-0 items-center justify-between gap-4 max-lg:mt-2">
        <Link to="/approvals" className="-ml-2 inline-flex h-10 items-center gap-2 rounded-[9px] px-2 text-[15.5px] font-[620] transition-colors hover:bg-ink/6">
          <ArrowLeft className="size-4" /> Approvals
        </Link>
        {waits && pile.length > 1 && (
          <Turner
            p={{
              page: place,
              last: pile.length - 1,
              turn: (by) => {
                const to = pile[place + by];
                if (!to) return;
                way.current = 0;
                go(`/approvals/${to.id}`, { replace: true });
              },
            }}
            back="The request before"
            on="The next request"
          />
        )}
      </div>
      {/* the sides are cut off here, so a sheet that leaves never widens the page */}
      <div className="-mx-4 flex min-h-0 flex-1 flex-col items-center overflow-x-clip px-4 pt-3 sm:-mx-5 sm:px-5 lg:-mx-7 lg:justify-center lg:px-7 xl:-mx-9 xl:px-9">
        <div className={cn("relative grid w-full max-w-[600px] lg:max-w-[1080px] [&>*]:col-start-1 [&>*]:row-start-1", waits && top.card.warnings.length > 1 ? "lg:h-[min(100%-76px,600px)]" : "lg:h-[min(100%-76px,510px)]")}>
          {under > 1 && <span aria-hidden className="slip absolute inset-x-[4%] -bottom-[18px] h-20 opacity-55" />}
          {under > 0 && <span aria-hidden className="slip absolute inset-x-[2%] -bottom-[9px] h-20 opacity-80" />}
          <AnimatePresence initial={false} custom={still ? 0 : way.current}>
            <Paper key={`${top.id}${waits ? "" : " end"}`} name={titleOf(top.card)} way={still ? 0 : way.current}>
              {waits ? <Ask a={top} after={still ? 0 : way.current} /> : <End a={top} fresh={answered} next={pile.find((x) => x.id !== top.id)?.id} />}
            </Paper>
          </AnimatePresence>
        </div>
        <p role="status" className="mt-8 flex min-h-11 max-w-full items-center justify-center gap-2 px-2 text-center text-[15px] text-ink-2">
          {before && waits && before.id !== top.id && (
            <span className="[overflow-wrap:anywhere]">
              {before.status === "succeeded" ? "Signed and passed: " : "Turned back: "}
              <Link to={`/approvals/${before.id}`} className="font-[620] text-ink underline underline-offset-4">
                {titleOf(before.card)}
              </Link>
            </span>
          )}
        </p>
      </div>
    </Page>
  );
}

function Paper({ name, way, children }: { name: string; way: number; children: React.ReactNode }) {
  const here = useIsPresent();
  return (
    <motion.article
      aria-label={name}
      aria-hidden={!here}
      inert={!here}
      variants={DEAL}
      custom={way}
      initial="in"
      animate="rest"
      exit="out"
      className={cn("slip relative grid rounded-[20px]! max-lg:p-6 max-lg:sm:p-9 lg:h-full lg:min-h-0 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.02fr)] lg:grid-rows-[minmax(0,1fr)_auto]", here ? "z-1" : "z-2")}
    >
      {children}
    </motion.article>
  );
}

/** A request that waits. On the left what is asked and your answer, on the right everything pera
 *  found in it. On a phone the two follow each other. */
function Ask({ a, after }: { a: Approval; after: number }) {
  const me = useMe().data;
  const now = useNow();
  const here = useIsPresent();
  const { stage, error, busyWith, changed, approve, reject } = useApprove(a, me?.wallet.address);
  const [did, setDid] = useState<"sign" | "reject">("sign");
  /** which way it goes, once it does */
  const leaving = (usePresenceData() as number | undefined) ?? 0;
  const signed = !here && leaving > 0;
  // while the sheet before it is still on top, a click meant for that one must not answer this one
  const [clear, setClear] = useState(!after);
  useEffect(() => {
    const id = window.setTimeout(() => setClear(true), after ? (after > 0 ? STAMPED + 0.55 : 0.55) * 1000 : 0);
    return () => window.clearTimeout(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only how it came matters
  }, []);
  const busy = stage !== "idle" || !here || !clear;
  const steps = a.card.steps.length;
  const c = a.card;
  return (
    <>
      <div className="lg:overflow-y-auto lg:px-9 lg:pt-8 lg:[@media(max-height:760px)]:pt-6">
        <div className="flex items-center gap-3.5">
          <RequestMark paper tool={a.tool} outflows={c.outflows} className="size-11" />
          <p className="min-w-0 truncate text-[16px] font-[560] text-paper-2">{a.assistant ?? "An assistant"} asks to</p>
        </div>
        <h1 className="mt-4 lg:[@media(max-height:760px)]:mt-3 lg:[@media(max-height:760px)]:text-[29px] font-display text-[clamp(27px,5vw,38px)] leading-[1.05] font-[740] tracking-[-0.03em] [overflow-wrap:anywhere] lg:text-[34px]">{titleOf(c)}</h1>
        <p className="mt-5 lg:[@media(max-height:760px)]:mt-3 text-[15px] text-paper-2">Its reason, word for word</p>
        <p className="text-[18px] leading-[1.45] font-[520] text-pretty">“{c.reason}”</p>
        {c.warnings.length > 0 && (
          <ul className="mt-4 mb-1 space-y-2 lg:[@media(max-height:760px)]:mt-3 lg:[@media(max-height:760px)]:space-y-1 lg:[@media(max-height:760px)]:text-[14.5px] border-l-[3px] border-[#b93a24] pl-3 text-[15.5px] leading-snug font-[600] text-pretty">
            {c.warnings.map((w) => (
              <li key={w} className="[overflow-wrap:anywhere]">
                {w}
              </li>
            ))}
          </ul>
        )}
      </div>
      <Found a={a} />
      {signed && <Stamp coin={moneyIn(a.tool, c.outflows)?.out} className="absolute top-36 right-4 z-1 w-[150px] lg:top-auto lg:right-auto lg:bottom-6 lg:left-[36%] lg:-ml-[84px] lg:w-[168px]" />}
      {/* answered, so what asked for an answer makes room for the stamp */}
      <div className={cn("pt-6 transition-opacity duration-150 lg:px-9 lg:pb-7", signed && "lg:opacity-0")}>
        {changed && <p className="mb-4 border-l-[3px] border-[#b93a24] pl-3 text-[15.5px] leading-snug font-[600]">This request changed since you opened it. Read it again before you sign.</p>}
        {steps > 1 && (
          <p className="mb-3 text-[15px] text-paper-2">
            Takes {steps} signatures: first {STEP[c.steps[0]!] ?? c.steps[0]}, then {STEP[c.steps[1]!] ?? c.steps[1]}. {a.step > 0 ? `${a.step} of ${steps} done.` : ""}
          </p>
        )}
        <div className="grid grid-cols-[auto_1fr] gap-2.5 sm:grid-cols-2 sm:gap-3">
          <button
            type="button"
            disabled={busy || a.step > 0}
            onClick={() => {
              setDid("reject");
              void reject();
            }}
            className="h-13 rounded-[10px] border border-paper-line px-5 text-[16px] font-[640] transition-colors hover:border-paper-ink disabled:opacity-45"
          >
            Reject
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              setDid("sign");
              void approve();
            }}
            className="h-13 rounded-[10px] bg-[#0a6670] px-2 text-[16px] font-[640] text-white transition-colors hover:bg-[#085058] disabled:bg-[#0a6670]/75"
          >
            {!here ? (did === "sign" ? "Signed" : "Turned back") : stage !== "idle" ? DOING[stage] : a.step > 0 ? "Sign the next step" : "Approve and sign"}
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
        <p className="mt-3.5 text-[14.5px] text-paper-2">This request goes away in {until(a.expiresAt, now)}.</p>
      </div>
    </>
  );
}

/** What became of a request. */
function End({ a, next, fresh }: { a: Approval; next?: string; fresh: boolean }) {
  const end = LOOK[a.status];
  const link = "text-[16px] font-[640] underline underline-offset-4";
  return (
    <>
      <div className="lg:overflow-y-auto lg:px-9 lg:pt-8">
        <RequestMark paper tool={a.tool} outflows={a.card.outflows} className="mb-5 size-12" />
        <h1 className="font-display text-[clamp(34px,5vw,52px)] leading-[0.98] font-[740] tracking-[-0.035em]">{end?.title}</h1>
        <p className="mt-3 max-w-[27em] text-[17px] leading-[1.45] text-pretty">{end?.text}</p>
        {a.result?.error?.message && <p className="mt-2 text-[16px] font-[600]">{a.result.error.message}</p>}
        {a.status === "succeeded" && <Stamp coin={moneyIn(a.tool, a.card.outflows)?.out} fresh={fresh} delay={0.25} className="mt-6 ml-2 w-[168px]" />}
      </div>
      <div className="min-h-0 max-lg:mt-6 lg:col-start-2 lg:row-span-2 lg:row-start-1 lg:overflow-y-auto lg:border-l lg:border-paper-line lg:px-9 lg:pt-5 lg:pb-8">
        <dl className="text-[16px] max-lg:border-t max-lg:border-paper-line">
          <PaperLine k="Request" v={titleOf(a.card)} />
          <PaperLine k="Its reason" v={`“${a.card.reason}”`} />
          <PaperLine k={a.decidedAt ? "Answered" : "Asked"} v={`${day(a.decidedAt ?? a.createdAt)}, ${clock(a.decidedAt ?? a.createdAt)}`} />
          {a.result?.tx_hashes?.map((h, i) => (
            <PaperLine key={h} k={a.result!.tx_hashes!.length > 1 ? `Transaction ${i + 1}` : "Transaction"} v={short(h, 8)} href={a.result?.explorer?.find((x) => x.includes(h)) ?? a.result?.explorer?.[i]} />
          ))}
        </dl>
      </div>
      <div className="flex flex-wrap items-center gap-x-6 gap-y-3 pt-7 lg:px-9 lg:pb-8">
        {next && (
          <Link to={`/approvals/${next}`} className="inline-flex h-12 items-center rounded-[10px] bg-[#0a6670] px-5 text-[16px] font-[640] text-white transition-colors hover:bg-[#085058]">
            Read the next request
          </Link>
        )}
        <Link to="/approvals" className={link}>
          All approvals
        </Link>
        <Link to="/activity" className={link}>
          All activity
        </Link>
      </div>
    </>
  );
}

/** Everything pera found in a request, the few things that matter first. */
function Found({ a }: { a: Approval }) {
  const [all, setAll] = useState(false);
  const c = a.card;
  const out = Object.entries(c.outflows).sort((x, y) => (assetCode(x[0]) === "XLM" ? 1 : 0) - (assetCode(y[0]) === "XLM" ? 1 : 0));
  const found = (label: string) => c.items.find((i) => i.label === label)?.value;
  // when the wallet has to agree to hold the asset first, the swap itself is still one signature away
  const gets = a.tool === "swap" ? (found("Receive at least") ?? / for at least (.+?) \(/.exec(found("Then") ?? "")?.[1]) : undefined;
  const message = a.tool === "sign" ? found("Message") : undefined;
  const to =
    c.facts.tool === "pay"
      ? c.facts.host
      : c.facts.tool === "swap"
        ? "Back to your own wallet"
        : (c.items.find((i) => i.label === "Destination" || i.label === "Contract" || i.label === "To")?.value ?? (c.recipients[0] ? short(c.recipients[0], 6) : "Nobody"));
  return (
    <div className="min-h-0 max-lg:mt-6 lg:col-start-2 lg:row-span-2 lg:row-start-1 lg:overflow-y-auto lg:border-l lg:border-paper-line lg:px-9 lg:pt-5 lg:pb-8">
      <dl className="text-[16px] max-lg:border-t max-lg:border-paper-line">
        {message !== undefined && <PaperLine k="What you sign" v={message} words />}
        <PaperLine k="Leaves your wallet" v={out.length ? out.map(([id, n]) => `${amount(n)} ${assetCode(id)}`).join(" and ") : "Nothing"} />
        {gets && <PaperLine k="You get" v={`At least ${gets}`} />}
        {message === undefined && <PaperLine k="Goes to" v={to} />}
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
  );
}

/** `words` is text somebody else wrote: as long as it likes, with its own line breaks, in a space of its own. */
function PaperLine({ k, v, href, small, words }: { k: string; v: string; href?: string; small?: boolean; words?: boolean }) {
  return (
    <div className={cn("grid gap-x-4 border-b border-paper-line sm:grid-cols-[150px_minmax(0,1fr)]", small ? "py-2" : "py-3")}>
      <dt className="text-paper-2">{k}</dt>
      <dd className={cn("[overflow-wrap:anywhere]", small ? "font-[540]" : "font-[620]", words && "max-h-[9.2em] overflow-y-auto whitespace-pre-wrap")}>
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

