import { ArrowUpRight, ArrowUUpLeft, CaretLeft, CaretRight, Check, CircleNotch, Hourglass, WarningCircle, Waves, X, type Icon } from "@phosphor-icons/react";
import { useEffect, useState, type CSSProperties } from "react";
import { Link } from "react-router-dom";

import { RequestMark } from "@/brand/coins";
import type { Operation, Tool } from "@/lib/api";
import { useAnswered, useOperations, usePending } from "@/lib/data";
import { ago, clock, day, outcome, ruleWords, titleOf, TOOL_NAME } from "@/lib/format";
import { cn } from "@/lib/utils";
import { Skeleton } from "@/ui/kit";

import { TOOL_ICON } from "./tools";
import { useFit, type Pager, type Turning } from "./useFit";

/** What a tool is, where there is no request yet. */
export function ToolMark({ tool, className }: { tool: Tool; className?: string }) {
  const I = TOOL_ICON[tool];
  return (
    <span className={cn("grid size-10 shrink-0 place-items-center rounded-[11px] bg-aqua/28 text-action dark:bg-aqua/12", className)}>
      <I className="size-[22px]" />
    </span>
  );
}

function sign(o: Operation): Icon {
  if (o.verdict === "deny") return ArrowUUpLeft;
  if (o.status === "succeeded") return o.mode === "auto" ? Waves : Check;
  if (o.status === "rejected") return X;
  if (o.status === "expired") return Hourglass;
  return o.status === "failed" || o.status === "unknown" ? WarningCircle : CircleNotch;
}

/** Everything about one operation that a row shows. */
function useRows(items: Operation[]) {
  const open = usePending().data;
  const answered = useAnswered().data;
  return items.map((o) => {
    const card = open?.find((a) => a.operationId === o.id);
    const paper = (card ?? answered?.find((a) => a.operationId === o.id))?.card;
    const denied = o.verdict === "deny";
    return {
      o,
      card,
      denied,
      Sign: sign(o),
      title: paper ? titleOf(paper) : o.title ? titleOf({ title: o.title }) : TOOL_NAME[o.tool],
      outflows: paper?.outflows,
      why: denied ? ruleWords(o.rule, o.result?.ruleText) : o.status === "failed" ? o.result?.error?.message : undefined,
      // the last one is where it ended: for a bridge that is on Base
      tx: o.txHashes[o.txHashes.length - 1]?.explorer,
    };
  });
}

const Outcome = ({ r }: { r: ReturnType<typeof useRows>[number] }) =>
  r.card ? (
    <Link to={`/approvals/${r.card.id}`} className="w-fit font-[650] text-action underline underline-offset-4">
      Waiting for you
    </Link>
  ) : (
    <p className={cn("flex items-center gap-1.5 font-[600] whitespace-nowrap", r.denied && "text-stop")}>
      <r.Sign weight="bold" className="size-4 shrink-0" />
      {outcome(r.o)}
    </p>
  );

export interface Pages extends Pager<Operation> {
  pending: boolean;
}

/** The list a page at a time. pera hands it out thirty by thirty; the pages here are as long as the screen allows. */
export function usePages(verdict: string | undefined, row: number, first: number): Pages {
  const q = useOperations(verdict);
  const [fit, rows] = useFit(row, first);
  const [page, setPage] = useState(0);
  useEffect(() => setPage(0), [verdict]);
  const all = q.data?.pages.flatMap((p) => p.items) ?? [];
  const last = q.hasNextPage ? null : Math.max(0, Math.ceil(all.length / rows) - 1);
  const at = last === null ? page : Math.min(page, last);
  const { hasNextPage, isFetchingNextPage, fetchNextPage } = q;
  useEffect(() => {
    // one page ahead, so that turning never waits
    if (hasNextPage && !isFetchingNextPage && all.length < (at + 2) * rows) void fetchNextPage();
  }, [all.length, at, rows, hasNextPage, isFetchingNextPage, fetchNextPage]);
  return { items: all.slice(at * rows, (at + 1) * rows), page: at, last, turn: (by) => setPage(Math.max(0, at + by)), pending: q.isPending, fit, rows };
}

export function Turner({ p, className, back = "Newer requests", on = "Older requests" }: { p: Turning; className?: string; back?: string; on?: string }) {
  if (p.last === 0) return null;
  const b = "grid size-9 place-items-center rounded-[9px] text-ink-2 transition-colors hover:bg-ink/8 hover:text-ink disabled:pointer-events-none disabled:opacity-35";
  return (
    <div className={cn("flex items-center", className)}>
      <button type="button" aria-label={back} disabled={p.page === 0} onClick={() => p.turn(-1)} className={b}>
        <CaretLeft weight="bold" className="size-4" />
      </button>
      <span aria-live="polite" className="min-w-[3.2em] text-center text-[14.5px] font-[600] text-ink-2">
        {p.page + 1}
        {p.last === null ? "" : ` of ${p.last + 1}`}
      </span>
      <button type="button" aria-label={on} disabled={p.last !== null && p.page >= p.last} onClick={() => p.turn(1)} className={b}>
        <CaretRight weight="bold" className="size-4" />
      </button>
    </div>
  );
}

/** Rows that share the height they are given. `wide` has room for the reason and the rule side by side. */
export function OperationRows({ p, empty, wide }: { p: Pages; empty: string; wide?: boolean }) {
  const rows = useRows(p.items);
  return (
    <div ref={p.fit} className="h-full min-h-0 lg:overflow-hidden lg:[--fit:1]">
      {p.pending ? (
        <Skeleton className="m-5 h-52" />
      ) : !rows.length ? (
        <p className="grid h-full place-items-center px-5 py-10 text-center text-[16px] text-pretty text-ink-2">{empty}</p>
      ) : (
        <ul className="grid lg:h-full lg:[grid-template-rows:repeat(var(--rows),minmax(0,1fr))]" style={{ "--rows": p.rows } as CSSProperties}>
          {rows.map((r) => (
            <li
              key={r.o.id}
              className={cn(
                "grid min-h-0 grid-cols-[40px_minmax(0,1fr)] items-center gap-x-3.5 border-line px-5 py-2.5 not-first:border-t sm:px-6 lg:py-0",
                wide ? "md:grid-cols-[40px_minmax(0,1fr)_minmax(0,300px)_92px] md:gap-x-5" : "sm:grid-cols-[40px_minmax(0,1fr)_auto]",
              )}
            >
              <RequestMark tool={r.o.tool} outflows={r.outflows} />
              <div className="min-w-0">
                <p className="truncate text-[16px] leading-snug font-[640]">{r.title}</p>
                <p title={r.o.reason} className="truncate text-[15px] leading-snug text-ink-2">
                  {!wide && r.why ? r.why : `“${r.o.reason}”`}
                </p>
              </div>
              {wide ? (
                <div className="col-start-2 mt-1 min-w-0 text-[15px] leading-snug md:col-start-auto md:mt-0">
                  <Outcome r={r} />
                  {r.why && (
                    <p title={r.why} className="mt-0.5 line-clamp-2 text-[14.5px] leading-[1.35] text-ink-2">
                      {r.why}
                    </p>
                  )}
                </div>
              ) : (
                <div className="col-start-2 mt-0.5 flex flex-wrap items-center gap-x-3 text-[15px] leading-snug sm:col-start-3 sm:mt-0 sm:block sm:[&>*]:ml-auto sm:[&>*]:justify-end sm:text-right">
                  <Outcome r={r} />
                  <p className="text-[14.5px] whitespace-nowrap text-ink-3">{ago(r.o.createdAt)}</p>
                </div>
              )}
              {wide && (
                <div className="col-start-2 flex gap-x-4 text-[14.5px] leading-snug text-ink-3 md:col-start-auto md:block md:text-right">
                  <p title={`${day(r.o.createdAt)}, ${clock(r.o.createdAt)}`}>{ago(r.o.createdAt)}</p>
                  {r.tx && (
                    <a href={r.tx} target="_blank" rel="noreferrer" aria-label="See the transaction on chain" className="inline-flex items-center gap-0.5 text-ink-2 underline-offset-4 hover:text-ink hover:underline">
                      On chain <ArrowUpRight className="size-3.5" />
                    </a>
                  )}
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
