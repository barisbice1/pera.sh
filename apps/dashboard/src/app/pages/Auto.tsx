import { ArrowUpRight } from "@phosphor-icons/react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import { Link } from "react-router-dom";

import type { Approval, Tool } from "@/lib/api";
import { useMe, useTokens } from "@/lib/data";
import { amount, assetCode, clock, day, TOOL_NAME, TOOL_TEXT, until } from "@/lib/format";
import { useOwner } from "@/lib/owner";
import { checkedGrant, checkedOwnerTx } from "@/lib/signing";
import { cn } from "@/lib/utils";
import { Button } from "@/ui/Button";
import { Notice, PageHead, Section, Skeleton, Slider, Switch } from "@/ui/kit";

import { words } from "../approve";
import { Harbour } from "../Harbour";

const NONE: Approval[] = [];
const never = () => "gone" as const;
const ORDER: Tool[] = ["pay", "swap", "bridge", "write", "sign"];

export function Auto() {
  const me = useMe().data;
  const { owner, api } = useOwner();
  const qc = useQueryClient();
  // Lives here so that the page stays put while pera has stopped but the signatures are still coming in.
  const kill = useMutation({
    mutationFn: async () => {
      const address = me!.wallet.address;
      const id = me!.grant!.id;
      // pera stops at this first call; what follows takes the record and pera's key off the account
      const { tx } = await api.grantKill(id);
      if (tx) {
        const hash = await checkedOwnerTx(tx, address, "kill");
        await api.submitOwnerTx({ xdr: tx.xdr, signature: await owner.signHash(address, hash) });
      }
      await owner.removePeraSigner(address);
      await api.grantSignerRemoved(id);
    },
    onSettled: () => qc.invalidateQueries({ queryKey: ["me"] }),
  });
  if (!me) return <Skeleton className="mt-6 h-[520px]" />;
  const on = me.grant?.status === "active";
  return (
    <>
      <PageHead
        title="Auto mode"
        lead={on ? "The chain is down. Requests inside the rules you signed pass without asking." : "Let the chain down for a while. The tools you pick then run inside your caps without asking, until the time you set."}
      />
      <Harbour open={NONE} down={on && !kill.isPending} fate={never} className="mb-10 h-[clamp(190px,27svh,260px)]" />
      {kill.error && <Notice className="mb-6">{words(kill.error)}</Notice>}
      {on || kill.isPending ? <Running killing={kill.isPending} onKill={() => kill.mutate()} /> : me.grant?.status === "ended" && me.peraSignerPresent ? <Leftover /> : <Setup />}
    </>
  );
}

/** Auto mode ran out by itself. pera no longer signs, but only the owner can take its key off the wallet. */
function Leftover() {
  const me = useMe().data!;
  const { owner, api } = useOwner();
  const qc = useQueryClient();
  const clear = useMutation({
    mutationFn: async () => {
      const address = me.wallet.address;
      await owner.removePeraSigner(address);
      const { tx } = await api.grantSignerCleared(me.grant!.id);
      if (!tx) return;
      const hash = await checkedOwnerTx(tx, address, "grant_clear");
      await api.submitOwnerTx({ xdr: tx.xdr, signature: await owner.signHash(address, hash) });
    },
    onSettled: () => qc.invalidateQueries({ queryKey: ["me"] }),
  });
  return (
    <div className="max-w-[640px]">
      <h2 className="font-display text-[28px] leading-[1.08] font-[740] tracking-[-0.025em]">Auto mode has ended</h2>
      <p className="mt-2 text-[16.5px] leading-[1.5] text-pretty text-ink-2">pera has stopped signing for you. Its key is still on your wallet, and only you can take it off. That also clears the old record from your account.</p>
      <Button onClick={() => clear.mutate()} disabled={clear.isPending} className="mt-5 h-13 px-6 text-[17px]">
        {clear.isPending ? "Taking it off" : "Take pera's key off"}
      </Button>
      {clear.error && <Notice className="mt-3">{words(clear.error)}</Notice>}
    </div>
  );
}

function Running({ killing, onKill }: { killing: boolean; onKill: () => void }) {
  const me = useMe().data!;
  const g = me.grant!;
  const tokens = useTokens().data ?? [];
  const [, tick] = useState(0);
  useEffect(() => {
    const id = window.setInterval(() => tick((n) => n + 1), 1000);
    return () => window.clearInterval(id);
  }, []);

  return (
    <div className="max-w-[760px]">
      <div className="flex flex-wrap items-end justify-between gap-6">
        <div>
          <p className="font-display text-[clamp(44px,7vw,76px)] leading-[0.95] font-[740] tracking-[-0.04em]">{until(g.expiresAt)}</p>
          <p className="mt-2 text-[16px] text-ink-2">
            until the chain comes back by itself, on {day(g.expiresAt)} at {clock(g.expiresAt)}
          </p>
        </div>
        <Button look="stop" onClick={onKill} disabled={killing} className="h-13 px-6 text-[17px]">
          {killing ? "Pulling it up" : "Pull it up now"}
        </Button>
      </div>
      <dl className="mt-10 border-t border-line text-[16px]">
        <Row k="May run without asking" v={g.rules.autoTools.map((t) => TOOL_NAME[t]).join(", ")} />
        <Row k="Caps" v={Object.entries(g.rules.perCall).map(([id, n]) => `${amount(n)} ${assetCode(id)} a call, ${amount(g.rules.daily[id])} a day`)} />
        <Row k="Assistants" v={`${g.rules.agentTokenHashes.length} of ${tokens.filter((t) => t.status === "active").length} active`} />
        <div className="grid gap-x-6 border-b border-line py-3 sm:grid-cols-[210px_minmax(0,1fr)]">
          <dt className="text-ink-2">Written on Stellar</dt>
          <dd className="font-[560]">
            {g.explorer ? (
              <a href={g.explorer} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 underline underline-offset-4">
                See the record <ArrowUpRight className="size-4" />
              </a>
            ) : (
              "On its way"
            )}
          </dd>
        </div>
      </dl>
      <Honest />
    </div>
  );
}

const Row = ({ k, v }: { k: string; v: string | string[] }) => (
  <div className="grid gap-x-6 border-b border-line py-3 sm:grid-cols-[210px_minmax(0,1fr)]">
    <dt className="text-ink-2">{k}</dt>
    <dd className="font-[560]">{Array.isArray(v) ? v.map((x) => <p key={x}>{x}</p>) : v}</dd>
  </div>
);

const Honest = () => (
  <p className="mt-6 max-w-[44em] text-[15px] leading-[1.5] text-pretty text-ink-2">
    Stellar does not enforce these limits itself. pera checks every request against them before it signs, and the record on your account lets anyone verify which limits you agreed to.
  </p>
);

const STEPS = ["Saving your choice", "Waiting for your signature", "Writing it on Stellar", "Letting pera sign for you", "Lowering the chain"];

function Setup() {
  const me = useMe().data!;
  const { owner, api } = useOwner();
  const qc = useQueryClient();
  const tokens = useTokens().data;
  const active = useMemo(() => tokens?.filter((t) => t.status === "active") ?? [], [tokens]);
  const p = me.policy?.policy;
  const [tools, setTools] = useState<Tool[]>(p?.autoTools.length ? [...p.autoTools] : ["pay"]);
  const [who, setWho] = useState<string[] | null>(null);
  const [days, setDays] = useState(7);
  const [at, setAt] = useState(0);
  const chosen = who ?? active.map((t) => t.id);

  const start = useMutation({
    mutationFn: async () => {
      const address = me.wallet.address;
      setAt(0);
      if (JSON.stringify([...tools].sort()) !== JSON.stringify([...p!.autoTools].sort())) {
        const { bridgeDestination: _, ...rest } = p!;
        await api.putPolicy({ ...rest, autoTools: tools });
      }
      const { grant, tx } = await api.grantDraft(days, chosen);
      setAt(1);
      const rulesHashHex = checkedGrant(grant, { owner: address, signerId: me.peraSignerId, days, tools, agents: chosen.length, policy: p! });
      const hash = await checkedOwnerTx(tx, address, "grant", { rulesHashHex });
      const signature = await owner.signHash(address, hash);
      setAt(2);
      await api.grantRecord(grant.id, { xdr: tx.xdr, signature });
      setAt(3);
      if (!me.peraSignerPresent) await owner.addPeraSigner(address, me.peraSignerId);
      setAt(4);
      await api.grantActivate(grant.id);
    },
    onSettled: () => qc.invalidateQueries({ queryKey: ["me"] }),
  });

  if (tokens && !active.length)
    return (
      <div className="max-w-[640px] border-t border-line pt-5">
        <p className="text-[18px] font-[640]">Connect an assistant first.</p>
        <p className="mt-1 text-[16px] text-ink-2">Auto mode is given to assistants you name, so there has to be one.</p>
        <Link to="/assistants" className="mt-4 inline-block text-[16px] font-[640] text-action underline underline-offset-4">
          Go to Assistants
        </Link>
      </div>
    );

  const end = new Date(Date.now() + days * 86400_000).toISOString();
  const none = !tools.length ? "Pick at least one tool." : !chosen.length ? "Pick at least one assistant." : null;
  return (
    <div className="max-w-[760px] space-y-11">
      <Section title="For how long">
        <div className="grid items-center gap-x-8 gap-y-3 sm:grid-cols-[170px_1fr]">
          <p className="font-display text-[40px] leading-none font-[740] tracking-[-0.03em]">
            {days} {days === 1 ? "day" : "days"}
          </p>
          <Slider min={1} max={30} step={1} value={[days]} onValueChange={(v) => setDays(v[0]!)} aria-label="Days" />
        </div>
      </Section>
      <Section title="What may run without asking">
        <ul className="border-t border-line">
          {ORDER.map((t) => (
            <li key={t} className="border-b border-line">
              <label className="flex cursor-pointer items-center gap-4 py-3">
                <span className="min-w-0 flex-1">
                  <span className="block text-[17px] font-[640]">{TOOL_NAME[t]}</span>
                  <span className="block text-[15px] text-ink-2">{TOOL_TEXT[t]}</span>
                </span>
                <Switch checked={tools.includes(t)} onCheckedChange={(c) => setTools((x) => (c ? [...x, t] : x.filter((y) => y !== t)))} aria-label={TOOL_NAME[t]} />
              </label>
            </li>
          ))}
        </ul>
      </Section>
      <Section title="For which assistants">
        <ul className="border-t border-line">
          {active.map((t) => (
            <li key={t.id} className="border-b border-line">
              <label className="flex cursor-pointer items-center gap-4 py-3">
                <span className="min-w-0 flex-1 truncate text-[17px] font-[640]">{t.name}</span>
                <Switch checked={chosen.includes(t.id)} onCheckedChange={(c) => setWho(c ? [...chosen, t.id] : chosen.filter((y) => y !== t.id))} aria-label={t.name} />
              </label>
            </li>
          ))}
        </ul>
      </Section>
      <div>
        <p className="max-w-[36em] text-[18px] leading-[1.5] font-[540] text-pretty">
          {none ??
            `Until ${day(end)}, ${chosen.length === 1 ? "one assistant" : `${chosen.length} assistants`} may ${tools.length === 5 ? "use every tool" : `use ${ORDER.filter((t) => tools.includes(t)).map((t) => TOOL_NAME[t].toLowerCase()).join(", ")}`} inside your caps without asking. Everything else still stops at the chain.`}
        </p>
        <Button onClick={() => start.mutate()} disabled={!!none || start.isPending || !p} className={cn("mt-5 h-13 px-6 text-[17px]", start.isPending && "min-w-[260px]")}>
          {start.isPending ? STEPS[at] : "Sign and lower the chain"}
        </Button>
        {start.error && <Notice className="mt-3">{words(start.error)}</Notice>}
        <Honest />
      </div>
    </div>
  );
}
