// The three things in the docs that words alone would not do.
import { RULES, type RuleCode } from "@pera/policy";
import { useState } from "react";

import { AgentLogo, markOf } from "@/brand/agents";
import { CLIENTS, clientOf, type ClientId } from "@/lib/clients";
import { cn } from "@/lib/utils";

import { Snippet } from "./Markdown";
import { API } from "./pages";

const WAVE = `M0 78${Array.from({ length: 12 }, () => "q5 -3 10 0t10 0").join("")}`;

/** Seen from the side: the end of the chain comes down on the right, and the boat is before, at, or past it. */
function Scene({ kind }: { kind: "deny" | "ask" | "allow" }) {
  const down = kind === "allow";
  const boat = { deny: "translate(74 78) scale(-1 1)", ask: "translate(104 78)", allow: "translate(196 78)" }[kind];
  return (
    <svg viewBox="0 0 240 112" className="block w-full" fill="none" aria-hidden>
      <path d={`${WAVE}V112H0Z`} fill="var(--aqua)" opacity=".34" />
      <path d={WAVE} stroke="var(--turquoise)" strokeWidth="1.6" />
      <g stroke="currentColor" strokeWidth="3.4" strokeLinecap="round" opacity={down ? 0.4 : 1} className="text-ink">
        {Array.from({ length: 7 }, (_, i) => (
          <g key={i} transform={down ? `translate(${88 + i * 13} ${100 - Math.sin((i / 6) * Math.PI) * -3})` : `translate(150 ${8 + i * 13}) rotate(90)`}>
            {i % 2 ? <path d="M-8.6 0H8.6" /> : <rect x="-9.4" y="-4.8" width="18.8" height="9.6" rx="4.8" />}
          </g>
        ))}
      </g>
      <g transform={boat}>
        <g transform="translate(-22 -31)">
          <path d="M22 1 12.6 16h18.8z" fill="var(--boat-paper)" stroke="var(--boat-ink)" strokeWidth="1.5" strokeLinejoin="round" />
          <path d="M1 13.5 10.5 18h23L43 13.5 36 34H8z" fill="var(--boat-paper)" stroke="var(--boat-ink)" strokeWidth="1.5" strokeLinejoin="round" />
        </g>
      </g>
      {kind === "deny" && <path d="M62 34c10-12 34-12 42 2m-42-2 1-11m-1 11 11 0" stroke="var(--stop)" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round" />}
      {kind === "allow" && <path d="M22 60h96m-9-8 9 8-9 8" stroke="var(--turquoise)" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round" />}
    </svg>
  );
}

export function Verdicts() {
  return (
    <div className="my-6 grid overflow-clip rounded-[14px] border border-line sm:grid-cols-3">
      {(
        [
          ["deny", "Turned back"],
          ["ask", "Asks you"],
          ["allow", "Passes on its own"],
        ] as const
      ).map(([k, name]) => (
        <figure key={k} className="border-line bg-sunk not-first:border-t sm:not-first:border-t-0 sm:not-first:border-l">
          <Scene kind={k} />
          <figcaption className="border-t border-line bg-surface px-4 py-2.5 text-[15.5px] font-[640] text-ink">{name}</figcaption>
        </figure>
      ))}
    </div>
  );
}

export function Connect() {
  const [id, setId] = useState<ClientId>("claude");
  return (
    <div className="my-6">
      <div role="radiogroup" aria-label="Your assistant" className="grid grid-cols-2 gap-2 sm:grid-cols-3">
        {CLIENTS.map((c) => (
          <button
            key={c.id}
            type="button"
            role="radio"
            aria-checked={id === c.id}
            onClick={() => setId(c.id)}
            className={cn("flex h-12 items-center gap-2.5 rounded-[12px] border px-3.5 text-left text-[15.5px] font-[600] text-ink transition-colors", id === c.id ? "border-turquoise bg-aqua/25 shadow-[inset_0_0_0_1px_var(--turquoise)] dark:bg-aqua/12" : "border-line bg-surface hover:border-line-strong")}
          >
            {markOf(c.name) && <AgentLogo name={c.name} className="size-5 shrink-0" />}
            {c.name}
          </button>
        ))}
      </div>
      <div className="mt-5 space-y-5">
        {clientOf(id)
          .snippets(`${API}/mcp`, "pat_…")
          .map((s) => (
            <div key={s.say}>
              <p className="mb-2">{s.say}</p>
              <Snippet code={s.code} lang={s.lang} />
            </div>
          ))}
      </div>
    </div>
  );
}

const STAGE = ["Along the way", "Fixed rules", "Lists", "Caps", "Auto mode"];

export function RuleTable({ verdict }: { verdict: "deny" | "ask" | "allow" }) {
  const codes = (Object.keys(RULES) as RuleCode[]).filter((c) => RULES[c].verdict === verdict);
  const stages = verdict === "deny" ? [1, 2, 3, 0] : [4];
  return (
    <div className="my-6 overflow-clip rounded-[14px] border border-line bg-surface">
      {stages.map((st, i) => (
        <section key={st} className={cn(i && "border-t border-line")}>
          {stages.length > 1 && <h3 className="border-b border-line bg-sunk px-4 py-2.5 text-[14.5px] font-[640] text-ink">{STAGE[st]}</h3>}
          <dl className="divide-y divide-line">
            {codes
              .filter((c) => RULES[c].stage === st)
              .map((c) => (
                <div key={c} className="grid gap-x-6 gap-y-0.5 px-4 py-2.5 sm:grid-cols-[230px_minmax(0,1fr)]">
                  <dt className="font-mono text-[14px] leading-[1.6] [overflow-wrap:anywhere] text-ink">{c}</dt>
                  <dd className="text-[15.5px] leading-[1.45] text-pretty">{RULES[c].text}</dd>
                </div>
              ))}
          </dl>
        </section>
      ))}
    </div>
  );
}
