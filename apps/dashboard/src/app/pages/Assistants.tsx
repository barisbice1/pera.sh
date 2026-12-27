import { CursorClick, Plugs } from "@phosphor-icons/react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { AnimatePresence, motion } from "motion/react";
import { useMemo, useState } from "react";

import { AgentLogo, markOf } from "@/brand/agents";
import type { AgentToken, CreatedToken } from "@/lib/api";
import { CLIENTS, clientOf, type ClientId } from "@/lib/clients";
import { useMe, useTokens } from "@/lib/data";
import { ago, day } from "@/lib/format";
import { useOwner } from "@/lib/owner";
import { cn } from "@/lib/utils";
import { Button } from "@/ui/Button";
import { Code, Dialog, Input, Notice, Page, PageHead, Skeleton } from "@/ui/kit";

import { words } from "../approve";
import { Turner } from "../OperationList";
import { usePager } from "../useFit";

/** A card and the gap under it. */
const CARD = 232;

export function Assistants() {
  const { data, isPending } = useTokens();
  const [adding, setAdding] = useState(false);
  const active = useMemo(() => data?.filter((t) => t.status === "active") ?? [], [data]);
  const past = useMemo(() => data?.filter((t) => t.status !== "active") ?? [], [data]);
  // the empty card is on every page, so one place is always taken
  const cards = usePager(active, { row: CARD, first: 50, cell: 280, taken: 1 });
  const gone = usePager(past, { row: 50, first: 6, taken: 1 });
  return (
    <Page>
      <PageHead title="Assistants" lead="Each assistant gets its own token. It lets the assistant ask, never sign. Revoke it and that assistant goes quiet at once.">
        <div className="flex shrink-0 items-center gap-3">
          <Turner p={cards} back="Earlier assistants" on="More assistants" className="panel px-1 py-0.5 max-lg:hidden" />
          <Button onClick={() => setAdding(true)}>Connect an assistant</Button>
        </div>
      </PageHead>
      <div className={cn("grid min-h-0 flex-1 grid-cols-1 gap-4 lg:gap-5", past.length > 0 && "lg:grid-cols-[minmax(0,1fr)_300px]")}>
        <div ref={cards.fit} className="min-h-0 lg:[--fit:1]">
          {isPending ? (
            <Skeleton className="h-48" />
          ) : (
            <ul className="grid gap-4 sm:grid-cols-2 lg:auto-rows-[212px] lg:grid-cols-[repeat(auto-fill,minmax(260px,1fr))] lg:gap-5">
              <AnimatePresence initial={false} mode="popLayout">
                {cards.items.map((t) => (
                  <TokenCard key={t.id} t={t} />
                ))}
              </AnimatePresence>
              <li className="grid">
                <button type="button" onClick={() => setAdding(true)} className="group flex min-h-[200px] flex-col items-start rounded-[16px] border-[1.5px] border-dashed border-line-strong p-5 text-left transition-colors hover:border-turquoise hover:bg-surface">
                  <span aria-hidden className="flex items-center gap-3.5 text-ink-2 transition-colors group-hover:text-ink">
                    {["Claude", "Codex", "Grok", "Hermes"].map((n) => (
                      <AgentLogo key={n} name={n} className="size-[26px]" />
                    ))}
                  </span>
                  <span className="mt-auto pt-6 text-[18px] leading-snug font-[660]">{active.length ? "Connect another one" : "Connect your first assistant"}</span>
                  <span className="mt-1 text-[15px] leading-snug text-pretty text-ink-2">Name it, give it one line, and ask it to buy something small.</span>
                </button>
              </li>
            </ul>
          )}
        </div>
        {past.length > 0 && (
          <div ref={gone.fit} className="min-h-0 lg:[--fit:1]">
          <section className="panel overflow-clip">
            <header className="flex h-13 shrink-0 items-center justify-between gap-3 border-b border-line pr-2 pl-5">
              <h2 className="text-[17px] font-[680] tracking-[-0.01em]">No longer connected</h2>
              <Turner p={gone} back="Later ones" on="Earlier ones" />
            </header>
              <ul className="divide-y divide-line">
                {gone.items.map((t) => (
                  <li key={t.id} className="flex h-12 items-center gap-3 px-5 text-[15px]">
                    <AgentLogo name={t.name} className="size-5 shrink-0 opacity-70" />
                    <span className="min-w-0 flex-1 truncate font-[580] text-ink-2">{t.name}</span>
                    <span className="shrink-0 text-[14.5px] text-ink-3">{t.status === "revoked" ? ago(t.revokedAt!) : `Ended ${day(t.expiresAt)}`}</span>
                  </li>
                ))}
              </ul>
          </section>
          </div>
        )}
      </div>
      <Connect open={adding} onOpenChange={setAdding} />
    </Page>
  );
}

/** Revoking asks for confirmation in the card itself, the way Obsidian UI's session list does. */
function TokenCard({ t }: { t: AgentToken }) {
  const { api } = useOwner();
  const grant = useMe().data?.grant;
  const auto = grant?.status === "active";
  const qc = useQueryClient();
  const [sure, setSure] = useState(false);
  const revoke = useMutation({ mutationFn: () => api.tokenRevoke(t.id), onSuccess: () => qc.invalidateQueries({ queryKey: ["tokens"] }) });
  return (
    <motion.li layout exit={{ opacity: 0, scale: 0.96 }} className="panel flex min-h-[200px] flex-col p-5">
      <div className="flex items-center gap-3.5">
        {markOf(t.name) ? <AgentLogo name={t.name} className="size-[34px] shrink-0" /> : <span className="font-display text-[30px] leading-none font-[740]">{t.name[0]?.toUpperCase()}</span>}
        <p className="min-w-0 truncate text-[19px] font-[680] tracking-[-0.01em]">{t.name}</p>
      </div>
      <dl className="mt-4 space-y-1 text-[15px]">
        <div className="flex justify-between gap-4">
          <dt className="text-ink-2">Last asked</dt>
          <dd className="font-[600]">{t.lastUsedAt ? ago(t.lastUsedAt) : "Not yet"}</dd>
        </div>
        <div className="flex justify-between gap-4">
          <dt className="text-ink-2">Its token ends</dt>
          <dd className="font-[600]">{day(t.expiresAt)}</dd>
        </div>
      </dl>
      <div className="mt-auto pt-3">
        {sure ? (
          <>
            <p className="mb-1.5 text-[14.5px] leading-tight font-[600]">{auto ? "Revoke it for good? Auto mode ends for it too." : "Revoke it for good?"}</p>
            <div className="grid grid-cols-2 gap-2">
              <Button look="line" onClick={() => setSure(false)} className="h-10">
                Keep
              </Button>
              <Button look="stop" onClick={() => revoke.mutate()} disabled={revoke.isPending} className="h-10">
                Revoke
              </Button>
            </div>
          </>
        ) : (
          <Button look="line" onClick={() => setSure(true)} className="h-10 w-full">
            Revoke
          </Button>
        )}
        {revoke.error && <Notice className="mt-3">{words(revoke.error)}</Notice>}
      </div>
    </motion.li>
  );
}

function Connect({ open, onOpenChange }: { open: boolean; onOpenChange: (o: boolean) => void }) {
  const { api } = useOwner();
  const qc = useQueryClient();
  const [client, setClient] = useState<ClientId>("claude");
  const [name, setName] = useState<string | null>(null);
  const [made, setMade] = useState<CreatedToken | null>(null);
  const known = client === "other" ? "" : clientOf(client).name;
  const called = (name ?? known).trim();
  const create = useMutation({
    mutationFn: () => api.tokenCreate(called, 90),
    onSuccess: (t) => {
      setMade(t);
      return qc.invalidateQueries({ queryKey: ["tokens"] });
    },
  });
  const close = (o: boolean) => {
    onOpenChange(o);
    if (!o)
      window.setTimeout(() => {
        setMade(null);
        setName(null);
        setClient("claude");
        create.reset();
      }, 250);
  };
  return (
    <Dialog open={open} onOpenChange={close} title={made ? `Give this to ${made.name}` : "Which assistant is it?"} lead={made ? "The token in it is shown only once. If you lose it, revoke this assistant and connect it again." : undefined} className={made ? "max-w-[660px]" : ""}>
      {!made ? (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (called) create.mutate();
          }}
        >
          <div role="radiogroup" aria-label="Assistant" className="grid grid-cols-2 gap-2 sm:grid-cols-3">
            {CLIENTS.map((c) => (
              <button
                key={c.id}
                type="button"
                role="radio"
                aria-checked={client === c.id}
                onClick={() => setClient(c.id)}
                className={cn("flex h-[86px] flex-col items-start justify-between rounded-[12px] border p-3 text-left text-[15px] font-[620] transition-colors", client === c.id ? "border-turquoise bg-aqua/22 shadow-[inset_0_0_0_1px_var(--turquoise)] dark:bg-aqua/10" : "border-line-strong hover:border-ink")}
              >
                {markOf(c.name) ? <AgentLogo name={c.name} className="size-6" /> : c.id === "cursor" ? <CursorClick className="size-6" /> : <Plugs className="size-6" />}
                {c.name}
              </button>
            ))}
          </div>
          <label className="mt-5 block text-[15px] font-[600]" htmlFor="agent-name">
            What you call it
          </label>
          <Input id="agent-name" value={name ?? known} onChange={(e) => setName(e.target.value)} placeholder="My assistant" maxLength={60} className="mt-1.5" />
          <p className="mt-3 text-[15px] text-ink-2">It can ask for the next 90 days, unless you revoke it sooner.</p>
          {create.error && <Notice className="mt-3">{words(create.error)}</Notice>}
          <Button type="submit" disabled={!called || create.isPending} className="mt-6 w-full">
            {create.isPending ? "Making its token" : "Continue"}
          </Button>
        </form>
      ) : (
        <>
          <ol className="space-y-5">
            {clientOf(client)
              .snippets(made.commands.mcpUrl, made.token)
              .map((s) => (
                <li key={s.say}>
                  <p className="mb-2 text-[15.5px] leading-snug font-[600]">{s.say}</p>
                  <Code text={s.code} />
                </li>
              ))}
            {made.tryPrompt && (
              <li>
                <p className="mb-2 text-[15.5px] leading-snug font-[600]">Then say this to it, and watch the harbour.</p>
                <Code text={made.tryPrompt} />
              </li>
            )}
          </ol>
          <Button onClick={() => close(false)} className="mt-6 w-full">
            Done
          </Button>
        </>
      )}
    </Dialog>
  );
}
