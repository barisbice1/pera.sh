import { ArrowUpRight } from "@phosphor-icons/react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { Link } from "react-router-dom";

import { AgentLogo, markOf } from "@/brand/agents";
import type { Approval, Tool } from "@/lib/api";
import { PRIVY_SIGNER_ID, USE_MOCK } from "@/lib/config";
import { useMe, useTokens } from "@/lib/data";
import { amount, ASSETS, assetCode, clock, day, TOOL_NAME, TOOL_TEXT, until } from "@/lib/format";
import { useOwner } from "@/lib/owner";
import { checkedGrant, checkedOwnerTx, SigningRefused } from "@/lib/signing";
import { Button, buttonClass } from "@/ui/Button";
import { Notice, Page, PageHead, Panel, Skeleton, Slider, Switch } from "@/ui/kit";

import { words } from "../approve";
import { Harbour } from "../Harbour";
import { ToolMark, Turner } from "../OperationList";
import { usePager } from "../useFit";

const HALVES = "grid min-h-0 flex-1 grid-cols-1 gap-4 lg:grid-cols-[minmax(0,1fr)_290px] lg:gap-5 xl:grid-cols-[minmax(0,1fr)_350px]";
const TALL = "flex min-h-0 min-w-0 flex-1 flex-col gap-4 lg:gap-5";
const ROW = "flex h-[58px] cursor-pointer items-center gap-3.5 px-5 transition-colors hover:bg-sunk/60 sm:px-6 lg:max-xl:px-4 lg:[@media(max-height:800px)]:h-[47px]";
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
    <Page>
      <PageHead
        title="Auto mode"
        lead={on ? "The chain is down. Requests inside the rules you signed pass without asking." : "Let the chain down for a while. The tools you pick then run inside your caps without asking, until the time you set."}
      />
      {kill.error && <Notice className="mb-5">{words(kill.error)}</Notice>}
      {on || kill.isPending ? <Running killing={kill.isPending} onKill={() => kill.mutate()} /> : me.grant?.status === "ended" && me.peraSignerPresent ? <Leftover /> : <Setup />}
    </Page>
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
    <div className={TALL}>
      <Water down={false} />
      <Panel>
        <h2 className="font-display text-[26px] leading-[1.08] font-[740] tracking-[-0.025em]">Auto mode has ended</h2>
        <p className="mt-2 max-w-[42em] text-[16.5px] leading-[1.5] text-pretty text-ink-2">pera has stopped signing for you. Its key is still on your wallet, and only you can take it off. That also clears the old record from your account.</p>
        <Button onClick={() => clear.mutate()} disabled={clear.isPending} className="mt-5 h-13 px-6 text-[17px]">
          {clear.isPending ? "Taking it off" : "Take pera's key off"}
        </Button>
        {clear.error && <Notice className="mt-3">{words(clear.error)}</Notice>}
      </Panel>
    </div>
  );
}

const Water = ({ down, children }: { down: boolean; children?: ReactNode }) => (
  <Harbour open={NONE} down={down} fate={never} className="h-[clamp(200px,29svh,280px)] rounded-[16px] lg:h-auto lg:min-h-[96px] lg:flex-1">
    {children}
  </Harbour>
);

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
    <div className={HALVES}>
      <div className={TALL}>
        <Water down={!killing}>
          <div className="pointer-events-none absolute inset-x-0 top-0 p-5 sm:p-7">
            <p className="font-display text-[clamp(40px,5vw,64px)] leading-[0.95] font-[740] tracking-[-0.04em]">{until(g.expiresAt)}</p>
            <p className="mt-2 text-[16px] font-[530]">
              until the chain comes back by itself, on {day(g.expiresAt)} at {clock(g.expiresAt)}
            </p>
          </div>
        </Water>
        <Panel title="What you signed" flush>
          <dl className="divide-y divide-line text-[16px]">
            <Row k="May run without asking" v={g.rules.autoTools.map((t) => TOOL_NAME[t]).join(", ")} />
            <Row k="Caps" v={Object.entries(g.rules.perCall).map(([id, n]) => `${amount(n)} ${assetCode(id)} a call, ${amount(g.rules.daily[id])} a day`)} />
            <Row k="Assistants" v={`${g.rules.agentTokenHashes.length} of ${tokens.filter((t) => t.status === "active").length} active`} />
            <div className="grid gap-x-6 px-5 py-3.5 sm:grid-cols-[210px_minmax(0,1fr)] sm:px-6">
              <dt className="text-ink-2">Written on Stellar</dt>
              <dd className="font-[600]">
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
        </Panel>
      </div>
      <Panel title="Changed your mind?" foot={<Honest />} className="self-start">
        <p className="text-[16px] leading-[1.5] text-pretty">Pull the chain up and pera stops at once. The record and pera's key then come off your wallet, which you sign for.</p>
        <Button look="stop" onClick={onKill} disabled={killing} className="mt-5 h-13 w-full text-[17px]">
          {killing ? "Pulling it up" : "Pull it up now"}
        </Button>
      </Panel>
    </div>
  );
}

const Row = ({ k, v }: { k: string; v: string | string[] }) => (
  <div className="grid gap-x-6 px-5 py-3.5 sm:grid-cols-[210px_minmax(0,1fr)] sm:px-6">
    <dt className="text-ink-2">{k}</dt>
    <dd className="font-[600]">{Array.isArray(v) ? v.map((x) => <p key={x}>{x}</p>) : v}</dd>
  </div>
);

const Honest = () => (
  <p className="text-[14.5px] leading-[1.5] text-pretty text-ink-2">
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
  const seats = usePager(active, { row: 58, first: 5 });

  const start = useMutation({
    mutationFn: async () => {
      const address = me.wallet.address;
      // the key that gets added is the one this site was built with, never one an answer names
      const signerId = USE_MOCK ? me.peraSignerId : PRIVY_SIGNER_ID;
      if (!signerId) throw new SigningRefused("Auto mode is not set up on this deployment yet.");
      setAt(0);
      if (JSON.stringify([...tools].sort()) !== JSON.stringify([...p!.autoTools].sort())) {
        const { bridgeDestination: _, ...rest } = p!;
        await api.putPolicy({ ...rest, autoTools: tools });
      }
      const { grant, tx } = await api.grantDraft(days, chosen);
      setAt(1);
      const rulesHashHex = checkedGrant(grant, { owner: address, signerId, days, tools, agents: chosen.length, policy: p! });
      const hash = await checkedOwnerTx(tx, address, "grant", { rulesHashHex });
      const signature = await owner.signHash(address, hash);
      setAt(2);
      await api.grantRecord(grant.id, { xdr: tx.xdr, signature });
      setAt(3);
      if (!me.peraSignerPresent) await owner.addPeraSigner(address, signerId);
      setAt(4);
      await api.grantActivate(grant.id);
    },
    onSettled: () => qc.invalidateQueries({ queryKey: ["me"] }),
  });

  if (tokens && !active.length)
    return (
      <div className={TALL}>
        <Water down={false} />
        <Panel className="shrink-0">
          <div className="flex flex-wrap items-center justify-between gap-5">
            <div>
              <p className="text-[19px] font-[680] tracking-[-0.01em]">Connect an assistant first</p>
              <p className="mt-0.5 text-[16px] text-ink-2">Auto mode is given to assistants you name, so there has to be one.</p>
            </div>
            <Link to="/assistants" className={buttonClass()}>
              Go to Assistants
            </Link>
          </div>
        </Panel>
      </div>
    );

  const end = new Date(Date.now() + days * 86400_000).toISOString();
  const none = !tools.length ? "Pick at least one tool." : !chosen.length ? "Pick at least one assistant." : null;
  return (
    <div className={HALVES}>
      <div className={TALL}>
        <Water down={false}>
          <p className="pointer-events-none absolute top-4 left-5 font-display text-[clamp(38px,4.4vw,60px)] leading-[0.95] font-[740] tracking-[-0.04em] sm:left-6 lg:[@media(max-height:800px)]:text-[38px]">
            {days} {days === 1 ? "day" : "days"}
          </p>
        </Water>
        <section className="panel flex shrink-0 items-center gap-5 px-5 py-3.5 sm:px-6">
          <h2 className="shrink-0 text-[17px] font-[680] tracking-[-0.01em]">For how long</h2>
          <Slider min={1} max={30} step={1} value={[days]} onValueChange={(v) => setDays(v[0]!)} aria-label="Days" />
        </section>
        <div className="grid shrink-0 gap-4 md:grid-cols-2 lg:gap-5">
          <Panel title="What may run without asking" flush>
            <ul className="divide-y divide-line">
              {ORDER.map((t) => (
                <li key={t}>
                  <label className={ROW}>
                    <ToolMark tool={t} className="size-9 rounded-[10px] lg:max-xl:hidden" />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-[16px] leading-snug font-[640]">{TOOL_NAME[t]}</span>
                      <span className="block truncate text-[14.5px] leading-snug text-ink-2 lg:max-xl:hidden lg:[@media(max-height:800px)]:hidden">{TOOL_TEXT[t]}</span>
                    </span>
                    <Switch checked={tools.includes(t)} onCheckedChange={(c) => setTools((x) => (c ? [...x, t] : x.filter((y) => y !== t)))} aria-label={TOOL_NAME[t]} />
                  </label>
                </li>
              ))}
            </ul>
          </Panel>
          <Panel title="For which assistants" flush action={<Turner p={seats} back="Earlier assistants" on="More assistants" className="-mr-3" />}>
            <ul className="divide-y divide-line">
              {seats.items.map((t) => (
                <li key={t.id}>
                  <label className={ROW}>
                    <span className="grid size-9 shrink-0 place-items-center lg:max-xl:hidden">{markOf(t.name) ? <AgentLogo name={t.name} className="size-[24px]" /> : <span className="font-display text-[20px] font-[740]">{t.name[0]?.toUpperCase()}</span>}</span>
                    <span className="min-w-0 flex-1 truncate text-[16px] font-[640]">{t.name}</span>
                    <Switch checked={chosen.includes(t.id)} onCheckedChange={(c) => setWho(c ? [...chosen, t.id] : chosen.filter((y) => y !== t.id))} aria-label={t.name} />
                  </label>
                </li>
              ))}
            </ul>
          </Panel>
        </div>
      </div>
      <Panel title="What you sign" className="self-start" foot={<Honest />}>
        <p className="font-display text-[26px] leading-[1.1] font-[740] tracking-[-0.025em]">Until {day(end)}</p>
        <p className="mt-2.5 text-[16px] leading-[1.5] text-pretty">
          {none ??
            `${chosen.length === 1 ? "One assistant" : `${chosen.length} assistants`} may ${tools.length === 5 ? "use every tool" : `use ${ORDER.filter((t) => tools.includes(t)).map((t) => TOOL_NAME[t].toLowerCase()).join(", ")}`} inside your caps without asking. Everything else still stops at the chain.`}
        </p>
        {p && (
          <dl className="mt-4 border-t border-line text-[15px] lg:[@media(max-height:760px)]:hidden">
            {ASSETS.filter(({ id }) => p.perCall[id]).map(({ id, code }) => (
              <div key={id} className="flex justify-between gap-4 border-b border-line py-2">
                <dt className="text-ink-2">{code}</dt>
                <dd className="font-[620]">
                  {amount(p.perCall[id])} a call, {amount(p.daily[id])} a day
                </dd>
              </div>
            ))}
          </dl>
        )}
        <Button onClick={() => start.mutate()} disabled={!!none || start.isPending || !p} className="mt-5 h-13 w-full px-3 text-[16.5px]">
          {start.isPending ? STEPS[at] : "Unleash pera"}
        </Button>
        {start.error && <Notice className="mt-3">{words(start.error)}</Notice>}
      </Panel>
    </div>
  );
}
