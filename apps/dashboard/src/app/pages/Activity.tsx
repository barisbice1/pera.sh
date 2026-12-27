import { useState } from "react";

import { useOperations } from "@/lib/data";
import { day } from "@/lib/format";
import { cn } from "@/lib/utils";
import { Button } from "@/ui/Button";
import { PageHead, Skeleton } from "@/ui/kit";

import { OperationList } from "../OperationList";

const FILTERS: Array<{ id: string | undefined; label: string; empty: string }> = [
  { id: undefined, label: "Everything", empty: "Nothing has been asked yet." },
  { id: "ask", label: "Asked you", empty: "No assistant has asked you for anything yet." },
  { id: "allow", label: "Passed on its own", empty: "Nothing has passed without asking. That only happens in auto mode." },
  { id: "deny", label: "Turned back", empty: "Your rules have not turned anything back yet." },
];

export function Activity() {
  const [f, setF] = useState(0);
  const q = useOperations(FILTERS[f]!.id);
  const items = q.data?.pages.flatMap((p) => p.items) ?? [];
  const days = [...new Set(items.map((o) => new Date(o.createdAt).toDateString()))];
  return (
    <>
      <PageHead title="Activity" lead="Every request your assistants made, with what became of it. The ones your rules turned back say which rule." />
      <div className="mb-7 flex flex-wrap gap-x-6 gap-y-2" role="tablist" aria-label="Filter">
        {FILTERS.map((x, i) => (
          <button key={x.label} type="button" role="tab" aria-selected={i === f} onClick={() => setF(i)} className={cn("relative py-1.5 text-[16px] font-[600] transition-colors", i === f ? "text-ink" : "text-ink-3 hover:text-ink")}>
            {x.label}
            <span className={cn("absolute inset-x-0 -bottom-px h-[2.5px] origin-left rounded-full bg-turquoise transition-transform duration-300 ease-out-soft", i === f ? "scale-x-100" : "scale-x-0")} />
          </button>
        ))}
      </div>
      {q.isPending ? (
        <Skeleton className="h-80" />
      ) : !items.length ? (
        <OperationList items={[]} empty={FILTERS[f]!.empty} />
      ) : (
        days.map((d) => (
          <section key={d} className="mb-9">
            <h2 className="mb-2 text-[16px] font-[660]">{d === new Date().toDateString() ? "Today" : day(d)}</h2>
            <OperationList items={items.filter((o) => new Date(o.createdAt).toDateString() === d)} empty="" />
          </section>
        ))
      )}
      {q.hasNextPage && (
        <Button look="line" onClick={() => void q.fetchNextPage()} disabled={q.isFetchingNextPage}>
          {q.isFetchingNextPage ? "Loading" : "Show older"}
        </Button>
      )}
    </>
  );
}
