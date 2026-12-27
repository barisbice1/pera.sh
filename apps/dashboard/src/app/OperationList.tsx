import { ArrowUpRight, ArrowsLeftRight, CurrencyCircleDollar, PenNib, Path, TerminalWindow, type Icon } from "@phosphor-icons/react";
import { stellarTxUrl } from "@pera/core/explorer";
import { Link } from "react-router-dom";

import type { Operation, Tool } from "@/lib/api";
import { usePending } from "@/lib/data";
import { ago, outcome, ruleWords, TOOL_NAME } from "@/lib/format";
import { cn } from "@/lib/utils";

export const TOOL_ICON: Record<Tool, Icon> = { pay: CurrencyCircleDollar, swap: ArrowsLeftRight, bridge: Path, sign: PenNib, write: TerminalWindow };

export function OperationList({ items, empty }: { items: Operation[]; empty: string }) {
  const open = usePending().data;
  if (!items.length) return <p className="max-w-[30em] border-t border-line pt-4 text-[16px] text-ink-2">{empty}</p>;
  return (
    <ul className="border-t border-line">
      {items.map((o) => {
        const I = TOOL_ICON[o.tool];
        const denied = o.verdict === "deny";
        const card = open?.find((a) => a.operationId === o.id);
        const why = denied ? ruleWords(o.rule, o.result?.ruleText) : o.status === "failed" ? o.result?.error?.message : null;
        const tx = o.txHashes[o.txHashes.length - 1];
        return (
          <li key={o.id} className="grid grid-cols-[28px_minmax(0,1fr)] gap-x-3 border-b sm:grid-cols-[28px_minmax(0,1fr)_auto] border-line py-3.5">
            <I className="mt-0.5 size-[22px] text-ink-2" />
            <div className="min-w-0">
              <p className="text-[16px] leading-snug font-[620]">{card?.card.title ?? TOOL_NAME[o.tool]}</p>
              <p className="mt-0.5 text-[15px] leading-snug text-ink-2 [overflow-wrap:anywhere]">“{o.reason}”</p>
              {why && <p className="mt-1 text-[15px] leading-snug text-ink [overflow-wrap:anywhere]">{why}</p>}
            </div>
            <div className="col-start-2 mt-1.5 flex flex-wrap gap-x-3 text-[15px] sm:col-start-3 sm:mt-0 sm:block sm:text-right">
              <p className={cn("font-[600]", denied && "text-stop")}>{card ? <Link to={`/approvals/${card.id}`} className="text-action underline-offset-4 hover:underline">Read it</Link> : outcome(o)}</p>
              <p className="text-ink-3 sm:mt-0.5">{ago(o.createdAt)}</p>
              {tx && (
                <a href={stellarTxUrl(tx)} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-ink-2 sm:mt-0.5 underline-offset-4 hover:text-ink hover:underline">
                  Transaction <ArrowUpRight className="size-3.5" />
                </a>
              )}
            </div>
          </li>
        );
      })}
    </ul>
  );
}
