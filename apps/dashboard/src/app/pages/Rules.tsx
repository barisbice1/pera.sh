import { ArrowUpRight, Trash } from "@phosphor-icons/react";
import { baseAddressUrl } from "@pera/core/explorer";
import type { Policy } from "@pera/policy";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";

import { useMe } from "@/lib/data";
import { amount, ASSETS, day, stroops } from "@/lib/format";
import { useOwner } from "@/lib/owner";
import { checkedHash } from "@/lib/signing";
import { cn } from "@/lib/utils";
import { Button } from "@/ui/Button";
import { Input, Notice, Page, PageHead, Panel, Skeleton } from "@/ui/kit";

import { words } from "../approve";
import { Turner } from "../OperationList";
import { usePager } from "../useFit";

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

  const lists = [
    {
      key: "payDomains" as const,
      tab: "Websites",
      title: "Websites it may pay",
      note: "pera pays only links on these sites. Use *.example.com to allow every subdomain.",
      placeholder: "api.example.com",
      check: (s: string) => (/^(\*\.)?([a-z0-9-]+\.)+[a-z][a-z0-9-]*$/i.test(s) ? null : "Write a site name such as api.example.com."),
    },
    {
      key: "payPayees" as const,
      tab: "People",
      title: "People it may pay",
      note: "A payment link also passes when the money goes to one of these Stellar addresses.",
      placeholder: "G…",
      mono: true,
      check: (s: string) => (/^G[A-Z2-7]{55}$/.test(s) ? null : "A Stellar address starts with G and has 56 characters."),
    },
    {
      key: "writeContracts" as const,
      tab: "Contracts",
      title: "Contracts it may call",
      note: "A contract that is not here never becomes a request.",
      placeholder: "C…",
      mono: true,
      check: (s: string) => (/^C[A-Z2-7]{55}$/.test(s) ? null : "A contract id starts with C and has 56 characters."),
    },
  ];
  const [tab, setTab] = useState(0);
  const { key: field, ...l } = lists[tab]!;

  return (
    <Page>
      <PageHead title="Rules" lead="What a request must fit before it may reach you at all. Anything outside is turned back and written down in Activity." />
      <div className="grid min-h-0 flex-1 grid-cols-1 gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.12fr)] lg:grid-rows-[minmax(0,1fr)_auto] lg:gap-x-5 lg:gap-y-0">
        <div className="flex min-h-0 min-w-0 flex-col gap-4 lg:row-span-2 lg:gap-5">
          <Panel title="Caps" className="shrink-0">
            <p className="text-[15px] leading-[1.45] text-pretty text-ink-2">The most that may leave your wallet. Waiting requests count too.</p>
            <div className="mt-3.5 grid grid-cols-[52px_1fr_1fr] items-center gap-x-3 gap-y-2.5 text-[16px] sm:grid-cols-[60px_1fr_1fr]">
              <span />
              <span className="text-[15px] text-ink-2">In one call</span>
              <span className="text-[15px] text-ink-2">In 24 hours</span>
              {ASSETS.map(({ id, code }) => (
                <Cap key={id} code={code} v={d.caps[id]!} on={(k, v) => setCap(id, k, v)} />
              ))}
            </div>
          </Panel>
          <Bridge />
        </div>
        <section className="panel flex min-h-0 min-w-0 flex-col overflow-clip">
          <div role="tablist" aria-label="Lists" className="flex shrink-0 gap-x-6 border-b border-line px-5 sm:px-6">
            {lists.map((x, i) => (
              <button key={x.key} type="button" role="tab" aria-selected={i === tab} onClick={() => setTab(i)} className={cn("relative h-14 text-[15.5px] font-[640] whitespace-nowrap transition-colors", i === tab ? "text-ink" : "text-ink-3 hover:text-ink")}>
                {x.tab} <span className="font-[520] text-ink-2">{d[x.key].length}</span>
                <span className={cn("absolute inset-x-0 bottom-0 h-[3px] origin-left bg-turquoise transition-transform duration-300 ease-out-soft", i === tab ? "scale-x-100" : "scale-x-0")} />
              </button>
            ))}
          </div>
          <List key={field} {...l} items={d[field]} onChange={(v) => setD((x) => ({ ...x, [field]: v }))} />
        </section>
        {/* on a desk the bar takes its room from the lists, so that the page still fits */}
        <div className={cn("grid shrink-0 lg:col-start-2 transition-[grid-template-rows,opacity] duration-300 ease-out-soft max-lg:fixed max-lg:inset-x-4 max-lg:bottom-[calc(76px+env(safe-area-inset-bottom))] max-lg:z-10", dirty ? "grid-rows-[1fr]" : "pointer-events-none grid-rows-[0fr] opacity-0")}>
          <div className="min-h-0 overflow-hidden">
            <div className="flex flex-wrap items-center gap-x-4 gap-y-3 rounded-[14px] bg-ink py-3 pr-3 pl-5 text-bg lg:mt-5">
              <p className="min-w-0 flex-1 basis-[180px] text-[15px] leading-snug font-[560]">{problem ?? (save.error ? words(save.error) : auto ? "Auto mode keeps the rules you signed until it ends." : "Not saved yet.")}</p>
              <button type="button" tabIndex={dirty ? 0 : -1} onClick={() => setD(saved)} className="h-10 rounded-[9px] px-3 text-[15px] font-[600] opacity-80 hover:opacity-100">
                Undo
              </button>
              <button type="button" tabIndex={dirty ? 0 : -1} disabled={!!problem || save.isPending} onClick={() => save.mutate()} className="h-10 rounded-[9px] bg-aqua px-4 text-[15px] font-[660] text-[#04191d] transition-opacity hover:opacity-90 disabled:opacity-50">
                {save.isPending ? "Saving" : "Save rules"}
              </button>
            </div>
          </div>
        </div>
      </div>
    </Page>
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

function List({ title, note, placeholder, items, check, onChange, mono }: { title: string; note: string; placeholder: string; items: string[]; check: (s: string) => string | null; onChange: (v: string[]) => void; mono?: boolean }) {
  const [v, setV] = useState("");
  const [bad, setBad] = useState<string | null>(null);
  const p = usePager(items, { row: 49, first: 50 });
  const add = () => {
    const s = v.trim();
    if (!s) return;
    const no = check(s) ?? (items.includes(s) ? "That one is already on the list." : null);
    if (no) return setBad(no);
    onChange([...items, s]);
    setV("");
  };
  return (
    <>
      <div className="flex shrink-0 items-start gap-4 px-5 pt-4 pb-3 sm:px-6">
        <p className="mr-auto text-[15px] leading-[1.45] text-pretty text-ink-2">{note}</p>
        <Turner p={p} back="Earlier in the list" on="Further in the list" className="-my-1.5 -mr-2 shrink-0" />
      </div>
      <div ref={p.fit} className="min-h-0 flex-1 border-t border-line lg:[--fit:1]">
        {items.length ? (
          <ul className="divide-y divide-line">
            {p.items.map((i) => (
              <li key={i} className="flex min-h-12 items-center gap-3 pr-3 pl-5 sm:pr-4 sm:pl-6 lg:h-12">
                <span title={i} className={cn("min-w-0 flex-1 max-lg:py-2 max-lg:[overflow-wrap:anywhere] lg:truncate", mono ? "font-mono text-[13.5px]" : "text-[16px] font-[560]")}>
                  {i}
                </span>
                <button type="button" onClick={() => onChange(items.filter((x) => x !== i))} aria-label={`Remove ${i}`} title="Remove" className="grid size-10 shrink-0 place-items-center rounded-[9px] text-ink-3 transition-colors hover:bg-ink/8 hover:text-stop">
                  <Trash className="size-[18px]" />
                </button>
              </li>
            ))}
          </ul>
        ) : (
          <p className="grid h-full place-items-center px-6 py-8 text-center text-[15.5px] text-ink-2">Nothing is on this list, so none are allowed.</p>
        )}
      </div>
      <div className="shrink-0 border-t border-line bg-sunk/60 px-5 py-3.5 sm:px-6">
        {bad && <Notice className="mb-2.5">{bad}</Notice>}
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
      </div>
    </>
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
    <Panel title="Where the bridge may lead">
      <p className="mb-3.5 text-[15px] leading-[1.45] text-pretty text-ink-2">USDC bridged to Base Sepolia can only arrive at this address. You sign for it, so an assistant cannot change it.</p>
      {now && (
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 rounded-[10px] border border-line px-3.5 py-3">
          <a href={baseAddressUrl(now.evmAddress)} target="_blank" rel="noreferrer" className="inline-flex min-w-0 items-center gap-1 font-mono text-[13.5px] underline underline-offset-4 [overflow-wrap:anywhere]">
            <span>
              {/* if it has to break, it breaks in the middle */}
              <span className="inline-block">{now.evmAddress.slice(0, 22)}</span>
              <span className="inline-block">{now.evmAddress.slice(22)}</span>
            </span>
            <ArrowUpRight className="size-4 shrink-0" />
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
          className={`flex gap-2 ${now ? "mt-3" : ""}`}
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
    </Panel>
  );
}
