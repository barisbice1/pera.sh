import { MagnifyingGlass } from "@phosphor-icons/react";
import { RULES } from "@pera/policy";
import * as DialogPrimitive from "@radix-ui/react-dialog";
import type { Tokens } from "marked";
import { useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";

import { CLIENTS } from "@/lib/clients";
import { cn } from "@/lib/utils";

import { lex, plain, slugOf } from "./Markdown";
import { hrefOf, PAGES } from "./pages";

interface Entry {
  href: string;
  page: string;
  head: string;
  text: string;
}

/** The words of the parts that are drawn from data, which the Markdown itself does not hold. */
function drawn(t: Tokens.Code): string | null {
  if (t.type !== "code") return null;
  if (t.lang === "connect") return CLIENTS.map((c) => c.name).join(", ");
  if (t.lang === "verdicts") return "";
  if (t.lang !== "rules") return null;
  return Object.entries(RULES)
    .filter(([, r]) => r.verdict === t.text.trim())
    .map(([code, r]) => `${code} ${r.text}`)
    .join(" ");
}

/** One entry for each section, so that a hit lands where the words are. */
function build(): Entry[] {
  return PAGES.flatMap((p) => {
    const out: Entry[] = [{ href: hrefOf(p), page: p.title, head: "", text: `${p.lead} ` }];
    for (const t of lex(p.body)) {
      if (t.type === "heading") {
        const head = plain((t as Tokens.Heading).tokens);
        out.push({ href: `${hrefOf(p)}#${slugOf(head)}`, page: p.title, head, text: "" });
      } else if (t.type !== "space") out[out.length - 1]!.text += `${drawn(t as Tokens.Code) ?? plain(t)} `;
    }
    return out;
  });
}

function find(all: Entry[], q: string): Entry[] {
  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return all.filter((e) => !e.head).slice(0, 7);
  return all
    .map((e) => {
      const [page, head, text] = [e.page.toLowerCase(), e.head.toLowerCase(), e.text.toLowerCase()];
      let score = 0;
      for (const w of words) {
        const s = (head.includes(w) ? 6 : 0) + (page.includes(w) ? (e.head ? 2 : 7) : 0) + (text.includes(w) ? 1 : 0);
        if (!s) return { e, score: 0 };
        score += s;
      }
      return { e, score };
    })
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, 9)
    .map((x) => x.e);
}

/** The words around the first hit. */
function around(text: string, q: string): string {
  const w = q.toLowerCase().split(/\s+/).filter(Boolean)[0];
  const i = w ? text.toLowerCase().indexOf(w) : 0;
  if (i <= 50) return text.slice(0, 130);
  const from = text.indexOf(" ", i - 45) + 1;
  return `… ${text.slice(from, from + 130)}`;
}

export function Search({ open, onOpenChange }: { open: boolean; onOpenChange: (o: boolean) => void }) {
  const go = useNavigate();
  const [q, setQ] = useState("");
  const [at, setAt] = useState(0);
  const all = useMemo(() => (open ? build() : []), [open]);
  const hits = useMemo(() => find(all, q), [all, q]);
  const list = useRef<HTMLUListElement>(null);
  useEffect(() => setAt(0), [q, open]);
  useEffect(() => {
    if (open) setQ("");
  }, [open]);
  useEffect(() => {
    list.current?.children[at]?.scrollIntoView({ block: "nearest" });
  }, [at]);
  const pick = (e: Entry | undefined) => {
    if (!e) return;
    onOpenChange(false);
    go(e.href);
  };
  return (
    <DialogPrimitive.Root open={open} onOpenChange={onOpenChange}>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay className="dialog-veil fixed inset-0 z-40 bg-[#021014]/55" />
        <DialogPrimitive.Content aria-describedby={undefined} className="fixed top-[max(12px,12svh)] left-1/2 z-50 flex max-h-[min(560px,76svh)] w-[calc(100vw-24px)] max-w-[620px] -translate-x-1/2 flex-col overflow-clip rounded-[18px] bg-surface text-ink shadow-2xl">
          <DialogPrimitive.Title className="sr-only">Search the docs</DialogPrimitive.Title>
          <label className="flex h-15 shrink-0 items-center gap-3 border-b border-line px-5">
            <MagnifyingGlass className="size-5 text-ink-3" />
            <input
              value={q}
              onChange={(e) => setQ(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                  e.preventDefault();
                  setAt((i) => Math.max(0, Math.min(hits.length - 1, i + (e.key === "ArrowDown" ? 1 : -1))));
                } else if (e.key === "Enter") pick(hits[at]);
              }}
              placeholder="Search the docs"
              role="combobox"
              aria-expanded
              aria-controls="docs-hits"
              aria-activedescendant={hits[at] ? `hit-${at}` : undefined}
              className="h-full min-w-0 flex-1 bg-transparent text-[17px] outline-none placeholder:text-ink-3"
            />
          </label>
          <ul ref={list} id="docs-hits" role="listbox" aria-label="Results" className="min-h-0 overflow-y-auto p-2">
            {hits.map((e, i) => (
              <li key={e.href} id={`hit-${i}`} role="option" aria-selected={i === at} onPointerMove={() => setAt(i)} onClick={() => pick(e)} className={cn("cursor-pointer rounded-[11px] px-3.5 py-2.5", i === at && "bg-aqua/30 dark:bg-aqua/14")}>
                <p className="text-[16px] leading-snug font-[640]">
                  {e.head || e.page}
                  {e.head && <span className="font-[480] text-ink-2"> in {e.page}</span>}
                </p>
                <p className="mt-0.5 line-clamp-1 text-[14.5px] text-ink-2">{around(e.text, q)}</p>
              </li>
            ))}
            {!hits.length && <li className="px-3.5 py-6 text-[16px] text-ink-2">Nothing about that. Try a shorter word.</li>}
          </ul>
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}
