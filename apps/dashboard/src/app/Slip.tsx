// A waiting request as the paper it came on.
import { Link } from "react-router-dom";

import { RequestMark } from "@/brand/coins";
import type { Approval } from "@/lib/api";
import { titleOf, until } from "@/lib/format";
import { cn } from "@/lib/utils";

/** How tall a slip is in a list on a desk, with the gap under it. */
export const SLIP = 152;

export function RequestSlip({ a, now, compact }: { a: Approval; now: number; compact?: boolean }) {
  return (
    <Link to={`/approvals/${a.id}`} className="slip group block overflow-clip transition-transform duration-300 ease-out-soft hover:-translate-y-0.5">
      <div className={cn("grid gap-x-4 gap-y-4 p-5", compact ? "" : "sm:grid-cols-[40px_minmax(0,1fr)_auto] sm:items-center sm:gap-x-5 sm:p-6 lg:h-[136px] lg:py-0")}>
        <RequestMark paper tool={a.tool} outflows={a.card.outflows} className={compact ? "hidden" : "max-sm:hidden"} />
        <div className="min-w-0">
          <p className={cn("font-display leading-[1.12] font-[720] tracking-[-0.025em] [overflow-wrap:anywhere]", compact ? "line-clamp-3 text-[20px]" : "text-[21px] sm:text-[24px] lg:line-clamp-2 lg:text-[22px]")}>{titleOf(a.card).replaceAll("…", "\u2060…\u2060")}</p>
          <p className={cn("mt-1.5 text-[15.5px] leading-[1.4] text-pretty text-paper-2 [overflow-wrap:anywhere]", compact ? "line-clamp-2" : "lg:line-clamp-1")}>“{a.card.reason}”</p>
        </div>
        <div className={cn("flex items-center gap-4", !compact && "sm:flex-row-reverse")}>
          <span className="inline-flex h-10 items-center rounded-[9px] bg-[#0a6670] px-4 text-[15px] font-[640] text-white transition-colors group-hover:bg-[#085058]">Read and sign</span>
          <span className="text-[14.5px] whitespace-nowrap text-paper-2">{until(a.expiresAt, now)} left</span>
        </div>
      </div>
    </Link>
  );
}
