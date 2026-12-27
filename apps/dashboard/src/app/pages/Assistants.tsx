import { useMutation, useQueryClient } from "@tanstack/react-query";
import { AnimatePresence, motion } from "motion/react";
import { useState } from "react";

import type { AgentToken, CreatedToken } from "@/lib/api";
import { useMe, useTokens } from "@/lib/data";
import { ago, day } from "@/lib/format";
import { useOwner } from "@/lib/owner";
import { cn } from "@/lib/utils";
import { Button } from "@/ui/Button";
import { Copy, Dialog, Input, Notice, PageHead, Skeleton } from "@/ui/kit";

import { words } from "../approve";

export function Assistants() {
  const { data, isPending } = useTokens();
  const [adding, setAdding] = useState(false);
  const active = data?.filter((t) => t.status === "active") ?? [];
  const past = data?.filter((t) => t.status !== "active") ?? [];
  return (
    <>
      <PageHead title="Assistants" lead="Each assistant gets its own token. It lets the assistant ask, never sign. Revoke it and that assistant goes quiet at once.">
        <Button onClick={() => setAdding(true)}>Connect an assistant</Button>
      </PageHead>
      {isPending ? (
        <Skeleton className="h-48" />
      ) : active.length ? (
        <ul className="border-t border-line">
          <AnimatePresence initial={false}>
            {active.map((t) => (
              <TokenRow key={t.id} t={t} />
            ))}
          </AnimatePresence>
        </ul>
      ) : (
        <div className="border-t border-line pt-5">
          <p className="text-[18px] font-[640]">No assistant is connected.</p>
          <p className="mt-1 max-w-[34em] text-[16px] text-ink-2">Name one, paste a single line into it, and ask it to buy something small.</p>
        </div>
      )}
      {past.length > 0 && (
        <section className="mt-12">
          <h2 className="mb-2 text-[16px] font-[660]">No longer connected</h2>
          <ul className="border-t border-line">
            {past.map((t) => (
              <li key={t.id} className="flex justify-between gap-4 border-b border-line py-3 text-[16px] text-ink-2">
                <span className="truncate">{t.name}</span>
                <span className="shrink-0 text-ink-3">{t.status === "revoked" ? `Revoked ${ago(t.revokedAt!)}` : `Ended on ${day(t.expiresAt)}`}</span>
              </li>
            ))}
          </ul>
        </section>
      )}
      <Connect open={adding} onOpenChange={setAdding} />
    </>
  );
}

/** Revoking asks for confirmation in the row itself, the way Obsidian UI's session list does. */
function TokenRow({ t }: { t: AgentToken }) {
  const { api } = useOwner();
  const me = useMe().data;
  const qc = useQueryClient();
  const [sure, setSure] = useState(false);
  const revoke = useMutation({ mutationFn: () => api.tokenRevoke(t.id), onSuccess: () => qc.invalidateQueries({ queryKey: ["tokens"] }) });
  return (
    <motion.li layout exit={{ opacity: 0, height: 0 }} className="overflow-hidden border-b border-line">
      <div className="flex flex-wrap items-center gap-x-6 gap-y-3 py-4">
        <div className="min-w-0 flex-1">
          <p className="truncate text-[18px] font-[660]">{t.name}</p>
          <p className="text-[15px] text-ink-2">
            {t.lastUsedAt ? `Last asked ${ago(t.lastUsedAt)}` : "Has not asked for anything yet"}. Ends on {day(t.expiresAt)}.
          </p>
        </div>
        {sure ? (
          <div className="flex items-center gap-2">
            <span className="mr-1 text-[15px] text-ink-2">{me?.grant?.status === "active" ? "Revoke, auto mode included?" : "Revoke it for good?"}</span>
            <Button look="quiet" onClick={() => setSure(false)} className="h-10 px-3">
              Keep
            </Button>
            <Button look="stop" onClick={() => revoke.mutate()} disabled={revoke.isPending} className="h-10 px-4">
              Revoke
            </Button>
          </div>
        ) : (
          <Button look="line" onClick={() => setSure(true)} className="h-10 px-4">
            Revoke
          </Button>
        )}
      </div>
      {revoke.error && <Notice className="pb-3">{words(revoke.error)}</Notice>}
    </motion.li>
  );
}

type Client = "claude" | "stdio" | "hermes" | "other";
const CLIENTS: Array<[Client, string]> = [
  ["claude", "Claude Code"],
  ["stdio", "Claude Code, with npx"],
  ["hermes", "Hermes"],
  ["other", "Another client"],
];

function Connect({ open, onOpenChange }: { open: boolean; onOpenChange: (o: boolean) => void }) {
  const { api } = useOwner();
  const qc = useQueryClient();
  const [name, setName] = useState("");
  const [made, setMade] = useState<CreatedToken | null>(null);
  const [client, setClient] = useState<Client>("claude");
  const create = useMutation({
    mutationFn: () => api.tokenCreate(name.trim(), 90),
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
        setName("");
        setClient("claude");
        create.reset();
      }, 250);
  };
  const code = made
    ? client === "claude"
      ? made.commands.claudeCode.http
      : client === "stdio"
        ? made.commands.claudeCode.stdio
        : text(client === "hermes" ? made.commands.hermes : made.commands.generic)
    : "";
  return (
    <Dialog
      open={open}
      onOpenChange={close}
      title={made ? `Give this to ${made.name}` : "Connect an assistant"}
      lead={made ? "It is shown only once. If you lose it, revoke this assistant and connect it again." : "The name is for you: it is how you tell your assistants apart."}
      className={made ? "max-w-[680px]" : ""}
    >
      {!made ? (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (name.trim()) create.mutate();
          }}
        >
          <label className="block text-[15px] font-[600]" htmlFor="agent-name">
            Name
          </label>
          <Input id="agent-name" autoFocus value={name} onChange={(e) => setName(e.target.value)} placeholder="Claude Code" maxLength={60} className="mt-1.5" />
          <p className="mt-3 text-[15px] text-ink-2">It can ask for the next 90 days, unless you revoke it sooner.</p>
          {create.error && <Notice className="mt-3">{words(create.error)}</Notice>}
          <Button type="submit" disabled={!name.trim() || create.isPending} className="mt-6 w-full">
            {create.isPending ? "Making its token" : "Continue"}
          </Button>
        </form>
      ) : (
        <>
          <div className="flex flex-wrap gap-x-5 gap-y-1" role="tablist" aria-label="Client">
            {CLIENTS.map(([id, label]) => (
              <button key={id} type="button" role="tab" aria-selected={client === id} onClick={() => setClient(id)} className={cn("border-b-[2.5px] py-1.5 text-[15px] font-[620] transition-colors", client === id ? "border-turquoise text-ink" : "border-transparent text-ink-3 hover:text-ink")}>
                {label}
              </button>
            ))}
          </div>
          <div className="mt-4 rounded-[12px] bg-sunk p-4">
            <pre className="max-h-[240px] overflow-auto font-mono text-[13.5px] leading-[1.6] break-all whitespace-pre-wrap">{code}</pre>
            <Copy text={code} className="mt-3 -ml-3" />
          </div>
          <p className="mt-5 text-[16px] font-[640]">Then try saying</p>
          <p className="mt-1 text-[16px] leading-[1.5] text-ink-2">“{made.tryPrompt}”</p>
          <Copy text={made.tryPrompt} className="mt-1 -ml-3" />
          <Button onClick={() => close(false)} className="mt-6 w-full">
            Done
          </Button>
        </>
      )}
    </Dialog>
  );
}

function text(v: unknown): string {
  return typeof v === "string" ? v : JSON.stringify(v, null, 2);
}
