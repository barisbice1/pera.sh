import { ArrowUpRight, Trash } from "@phosphor-icons/react";
import { baseAddressUrl } from "@pera/core/explorer";
import type { Policy } from "@pera/policy";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useState, type ReactNode } from "react";

import { useMe } from "@/lib/data";
import { amount, ASSETS, day, stroops } from "@/lib/format";
import { useOwner } from "@/lib/owner";
import { checkedHash } from "@/lib/signing";
import { Button } from "@/ui/Button";
import { Input, Notice, PageHead, Section, Skeleton } from "@/ui/kit";

import { words } from "../approve";

type Caps = Record<string, { call: string; day: string }>;
interface Draft {
  caps: Caps;
  writeContracts: string[];
  payDomains: string[];
  payPayees: string[];
}

const plain = (s: string | undefined) => (s ? amount(s).replace(/,/g, "") : "");
const toDraft = (p: Policy): Draft => ({
  caps: Object.fromEntries(ASSETS.map(({ id }) => [id, { call: plain(p.perCall[id]), day: plain(p.daily[id]) }])),
  writeContracts: [...p.writeContracts],
  payDomains: [...p.payDomains],
  payPayees: [...p.payPayees],
});

export function Rules() {
  const me = useMe().data;
  if (!me) return <Skeleton className="mt-6 h-[520px]" />;
  if (!me.policy) return <PageHead title="Rules" lead="Your rules cannot be loaded right now. Try again in a moment." />;
  return <Form policy={me.policy.policy} version={me.policy.version} auto={me.grant?.status === "active"} />;
}

function Form({ policy, version, auto }: { policy: Policy; version: number; auto: boolean }) {
  const { api } = useOwner();
  const qc = useQueryClient();
  const saved = useMemo(() => toDraft(policy), [policy]);
  const [d, setD] = useState<Draft>(saved);
  useEffect(() => setD(saved), [saved, version]);
  const dirty = JSON.stringify(d) !== JSON.stringify(saved);

  const problem = (() => {
    for (const { id, code } of ASSETS) {
      const c = d.caps[id]!;
      if (!c.call && !c.day) continue;
      const a = stroops(c.call);
      const b = stroops(c.day);
      if (a === null || b === null) return `Give both ${code} caps as a number, or leave both empty.`;
      if (BigInt(b) < BigInt(a)) return `The daily ${code} cap has to be at least the cap for one call.`;
    }
    return null;
  })();

  const save = useMutation({
    mutationFn: () => {
      const known = new Set(ASSETS.map((a) => a.id));
      const rest = (m: Record<string, string>) => Object.fromEntries(Object.entries(m).filter(([k]) => !known.has(k)));
      const set = ASSETS.filter(({ id }) => d.caps[id]!.call);
      return api.putPolicy({
        version: 1,
        autoTools: policy.autoTools,
        perCall: { ...rest(policy.perCall), ...Object.fromEntries(set.map(({ id }) => [id, stroops(d.caps[id]!.call)!])) },
        daily: { ...rest(policy.daily), ...Object.fromEntries(set.map(({ id }) => [id, stroops(d.caps[id]!.day)!])) },
        writeContracts: d.writeContracts,
        payDomains: d.payDomains,
        payPayees: d.payPayees,
      });
    },
    onSuccess: () => qc.invalidateQueries({ queryKey: ["me"] }),
  });

  const setCap = (id: string, k: "call" | "day", v: string) => setD((x) => ({ ...x, caps: { ...x.caps, [id]: { ...x.caps[id]!, [k]: v } } }));

  return (
    <>
      <PageHead title="Rules" lead="What a request must fit before it may reach you at all. Anything outside is turned back and written down in Activity." />
      <div className="max-w-[760px] space-y-12">
        <Section title="Caps" note="The most that may leave your wallet in one call, and in any 24 hours. Waiting requests count too.">
          <div className="grid grid-cols-[64px_1fr_1fr] items-center gap-x-4 gap-y-3 text-[16px]">
            <span />
            <span className="text-[15px] text-ink-2">In one call</span>
            <span className="text-[15px] text-ink-2">In 24 hours</span>
            {ASSETS.map(({ id, code }) => (
              <Cap key={id} code={code} v={d.caps[id]!} on={(k, v) => setCap(id, k, v)} />
            ))}
          </div>
        </Section>

        <List
          title="Websites it may pay"
          note="pera pays only links on these sites. Use *.example.com to allow every subdomain."
          placeholder="api.example.com"
          items={d.payDomains}
          check={(s) => (/^(\*\.)?([a-z0-9-]+\.)+[a-z][a-z0-9-]*$/i.test(s) ? null : "Write a site name such as api.example.com.")}
          onChange={(payDomains) => setD((x) => ({ ...x, payDomains }))}
        />
        <List
          title="People it may pay"
          note="A payment link also passes when the money goes to one of these Stellar addresses."
          placeholder="G…"
          mono
          items={d.payPayees}
          check={(s) => (/^G[A-Z2-7]{55}$/.test(s) ? null : "A Stellar address starts with G and has 56 characters.")}
          onChange={(payPayees) => setD((x) => ({ ...x, payPayees }))}
        />
        <List
          title="Contracts it may call"
          note="A contract that is not here never becomes a request."
          placeholder="C…"
          mono
          items={d.writeContracts}
          check={(s) => (/^C[A-Z2-7]{55}$/.test(s) ? null : "A contract id starts with C and has 56 characters.")}
          onChange={(writeContracts) => setD((x) => ({ ...x, writeContracts }))}
        />
        <Bridge />
      </div>

      <div className={`sticky bottom-20 z-10 mt-10 max-w-[760px] transition-[opacity,transform] duration-300 lg:bottom-6 ${dirty ? "opacity-100" : "pointer-events-none translate-y-3 opacity-0"}`}>
        <div className="flex flex-wrap items-center gap-x-4 gap-y-3 rounded-[14px] bg-ink py-3 pr-3 pl-5 text-bg">
          <p className="mr-auto text-[15px] font-[560]">{problem ?? (save.error ? words(save.error) : auto ? "Auto mode keeps the rules you signed until it ends." : "You have changes that are not saved.")}</p>
          <button type="button" onClick={() => setD(saved)} className="h-10 rounded-[9px] px-3 text-[15px] font-[600] opacity-80 hover:opacity-100">
            Undo
          </button>
          <button type="button" disabled={!!problem || save.isPending} onClick={() => save.mutate()} className="h-10 rounded-[9px] bg-aqua px-4 text-[15px] font-[660] text-[#04191d] transition-opacity hover:opacity-90 disabled:opacity-50">
            {save.isPending ? "Saving" : "Save rules"}
          </button>
        </div>
      </div>
    </>
  );
}

function Cap({ code, v, on }: { code: string; v: { call: string; day: string }; on: (k: "call" | "day", v: string) => void }) {
  return (
    <>
      <span className="font-[660]">{code}</span>
      <Input inputMode="decimal" aria-label={`${code} in one call`} value={v.call} placeholder="No cap" onChange={(e) => on("call", e.target.value)} className="" />
      <Input inputMode="decimal" aria-label={`${code} in 24 hours`} value={v.day} placeholder="No cap" onChange={(e) => on("day", e.target.value)} className="" />
    </>
  );
}

function List({ title, note, placeholder, items, check, onChange, mono }: { title: string; note: ReactNode; placeholder: string; items: string[]; check: (s: string) => string | null; onChange: (v: string[]) => void; mono?: boolean }) {
  const [v, setV] = useState("");
  const [bad, setBad] = useState<string | null>(null);
  const add = () => {
    const s = v.trim();
    if (!s) return;
    const p = check(s) ?? (items.includes(s) ? "That one is already on the list." : null);
    if (p) return setBad(p);
    onChange([...items, s]);
    setV("");
  };
  return (
    <Section title={title} note={note}>
      {items.length > 0 && (
        <ul className="mb-3 border-t border-line">
          {items.map((i) => (
            <li key={i} className="flex items-center gap-3 border-b border-line py-1.5">
              <span className={`min-w-0 flex-1 [overflow-wrap:anywhere] ${mono ? "font-mono text-[13.5px]" : "text-[16px] font-[560]"}`}>{i}</span>
              <button type="button" onClick={() => onChange(items.filter((x) => x !== i))} aria-label={`Remove ${i}`} title="Remove" className="grid size-10 shrink-0 place-items-center rounded-[9px] text-ink-3 transition-colors hover:bg-ink/8 hover:text-stop">
                <Trash className="size-[18px]" />
              </button>
            </li>
          ))}
        </ul>
      )}
      <form
        className="flex gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          add();
        }}
      >
        <Input
          value={v}
          placeholder={placeholder}
          aria-label={`Add to ${title.toLowerCase()}`}
          spellCheck={false}
          autoCapitalize="off"
          onChange={(e) => {
            setV(e.target.value);
            setBad(null);
          }}
          className={mono ? "font-mono text-[14px]" : ""}
        />
        <Button type="submit" look="line">
          Add
        </Button>
      </form>
      {bad && <Notice className="mt-2">{bad}</Notice>}
      {!items.length && !bad && <p className="mt-2.5 text-[15px] text-ink-3">Nothing is on this list, so none are allowed.</p>}
    </Section>
  );
}

/** The bridge address is not part of the form: changing it takes the owner's signature. */
function Bridge() {
  const me = useMe().data;
  const { owner, api } = useOwner();
  const qc = useQueryClient();
  const [v, setV] = useState("");
  const [edit, setEdit] = useState(false);
  const now = me?.bridgeDestination;
  const m = useMutation({
    mutationFn: async () => {
      const address = v.trim();
      const c = await api.bridgeStart(address);
      if (!c.message.toLowerCase().includes(address.toLowerCase())) throw new Error("Not signed: the message names another address.");
      const hash = await checkedHash({ kind: "message", message: c.message, hashHex: c.hashHex }, me!.wallet.address);
      await api.bridgeConfirm(address, await owner.signHash(me!.wallet.address, hash));
    },
    onSuccess: () => {
      setEdit(false);
      setV("");
      return qc.invalidateQueries({ queryKey: ["me"] });
    },
  });
  const ok = /^0x[0-9a-fA-F]{40}$/.test(v.trim());
  return (
    <Section title="Where the bridge may lead" note="USDC bridged to Base Sepolia can only arrive at this address. You sign for it, so an assistant cannot change it.">
      {now && (
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 border-y border-line py-3">
          <a href={baseAddressUrl(now.evmAddress)} target="_blank" rel="noreferrer" className="inline-flex min-w-0 items-center gap-1 font-mono text-[13.5px] underline underline-offset-4 [overflow-wrap:anywhere]">
            {now.evmAddress} <ArrowUpRight className="size-4 shrink-0" />
          </a>
          <span className="text-[15px] text-ink-3">Signed on {day(now.confirmedAt)}</span>
          {!edit && (
            <button type="button" onClick={() => setEdit(true)} className="ml-auto text-[15px] font-[620] text-action underline-offset-4 hover:underline">
              Change
            </button>
          )}
        </div>
      )}
      {(!now || edit) && (
        <form
          className="mt-3 flex gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            if (ok) m.mutate();
          }}
        >
          <Input value={v} onChange={(e) => setV(e.target.value)} placeholder="0x…" aria-label="Base address" spellCheck={false} className="font-mono text-[14px]" />
          <Button type="submit" disabled={!ok || m.isPending}>
            {m.isPending ? "Signing" : "Sign and save"}
          </Button>
        </form>
      )}
      {m.error && <Notice className="mt-2">{words(m.error)}</Notice>}
    </Section>
  );
}
