import { useState } from "react";

import { cn } from "@/lib/utils";
import { Page, PageHead } from "@/ui/kit";

import { OperationRows, Turner, usePages } from "../OperationList";

const FILTERS: Array<{ id: string | undefined; label: string; empty: string }> = [
  { id: undefined, label: "Everything", empty: "Nothing has been asked yet." },
  { id: "ask", label: "Asked you", empty: "No assistant has asked you for anything yet." },
  { id: "allow", label: "Passed on its own", empty: "Nothing has passed without asking. That only happens in auto mode." },
  { id: "deny", label: "Turned back", empty: "Your rules have not turned anything back yet." },
];

export function Activity() {
  const [f, setF] = useState(0);
  const pages = usePages(FILTERS[f]!.id, 80, 8);
  return (
    <Page>
      <PageHead title="Activity" lead="Every request your assistants made, with what became of it. The ones your rules turned back say which rule." />
      <section className="panel flex min-h-0 flex-1 flex-col overflow-clip">
        <div className="flex items-center gap-4 border-b border-line pr-3 pl-5 sm:pl-6">
          <div className="flex min-w-0 flex-1 gap-x-6 overflow-x-auto [scrollbar-width:none]" role="tablist" aria-label="Filter">
            {FILTERS.map((x, i) => (
              <button key={x.label} type="button" role="tab" aria-selected={i === f} onClick={() => setF(i)} className={cn("relative h-14 shrink-0 text-[15.5px] font-[620] whitespace-nowrap transition-colors", i === f ? "text-ink" : "text-ink-3 hover:text-ink")}>
                {x.label}
                <span className={cn("absolute inset-x-0 bottom-0 h-[3px] origin-left bg-turquoise transition-transform duration-300 ease-out-soft", i === f ? "scale-x-100" : "scale-x-0")} />
              </button>
            ))}
          </div>
          <Turner p={pages} className="max-sm:hidden" />
        </div>
        <div className="min-h-0 flex-1">
          <OperationRows wide p={pages} empty={FILTERS[f]!.empty} />
        </div>
        <Turner p={pages} className="justify-center border-t border-line py-1.5 sm:hidden" />
      </section>
    </Page>
  );
}
