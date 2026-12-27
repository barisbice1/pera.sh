import { ArrowUpRight, Check } from "@phosphor-icons/react";
import NumberFlow from "@number-flow/react";
import { useMutation, useQueryClient } from "@tanstack/react-query";

import { useMe } from "@/lib/data";
import { num, USDC } from "@/lib/format";
import { useOwner } from "@/lib/owner";
import { checkedOwnerTx } from "@/lib/signing";
import { Button, buttonClass } from "@/ui/Button";
import { Copy, Notice, Page, PageHead, Panel, Skeleton, Split, Stack } from "@/ui/kit";

import { words } from "../approve";

export function WalletPage() {
  const me = useMe().data;
  const { owner, api } = useOwner();
  const qc = useQueryClient();
  const refresh = () => qc.invalidateQueries({ queryKey: ["me"] });
  const fund = useMutation({ mutationFn: api.fund, onSuccess: refresh });
  const trust = useMutation({
    mutationFn: async () => {
      const tx = await api.trustline();
      const hash = await checkedOwnerTx(tx, me!.wallet.address, "trustline");
      await api.submitOwnerTx({ xdr: tx.xdr, signature: await owner.signHash(me!.wallet.address, hash) });
    },
    onSuccess: refresh,
  });
  if (!me) return <Skeleton className="mt-6 h-[480px]" />;
  const usdc = me.balances?.classic.find((b) => b.asset === USDC.sac);
  const exists = me.balances?.exists ?? false;
  return (
    <Page>
      <PageHead title="Wallet" lead="A Stellar testnet account only you can sign for. The coins in it are for trying things out and have no value." />
      <Split>
        <Stack>
          <Panel flush>
            <dl className="grid divide-line max-sm:divide-y sm:grid-cols-2 sm:divide-x">
              {[
                { code: "USDC", v: num(usdc?.amount), note: "What payments and the bridge use" },
                { code: "XLM", v: num(me.balances?.xlm), note: "What the network's fees are paid in" },
              ].map(({ code, v, note }) => (
                <div key={code} className="flex flex-col px-5 py-5 sm:px-6 lg:[@media(max-height:800px)]:py-4">
                  <dt className="text-[16px] font-[640]">{code}</dt>
                  <dd className="mt-3 font-display text-[clamp(38px,4vw,56px)] leading-none font-[740] tracking-[-0.04em]">
                    <NumberFlow locales="en-US" value={v} format={{ maximumFractionDigits: 2 }} />
                  </dd>
                  <dd className="mt-2.5 text-[14.5px] text-ink-2 lg:max-xl:hidden">{note}</dd>
                </div>
              ))}
            </dl>
            <div className="border-t border-line bg-sunk/60 px-5 py-3 sm:px-6">
              <p className="font-mono text-[14px] leading-[1.6] break-all">
                <span className="sr-only">Address </span>
                {me.wallet.address}
              </p>
              <div className="mt-0.5 -ml-3 flex flex-wrap">
                <Copy text={me.wallet.address} label="Copy address" />
                <a href={me.wallet.explorer} target="_blank" rel="noreferrer" className="inline-flex h-9 items-center gap-1.5 rounded-[9px] px-3 text-[14px] font-[620] text-ink-2 transition-colors hover:bg-ink/8 hover:text-ink">
                  See it on Stellar Expert <ArrowUpRight className="size-4" />
                </a>
              </div>
            </div>
          </Panel>

          <Panel title="Fill it with test coins" flush>
            <ol className="divide-y divide-line">
              <Step n={1} title="Get XLM" text="Test XLM pays the network fees." done={exists}>
                <Button onClick={() => fund.mutate()} disabled={fund.isPending}>
                  {fund.isPending ? "Asking the faucet" : "Get test XLM"}
                </Button>
              </Step>
              <Step n={2} title="Accept USDC" text="A Stellar account has to agree to hold USDC once." done={!!usdc}>
                <Button onClick={() => trust.mutate()} disabled={!exists || trust.isPending}>
                  {trust.isPending ? "Signing" : "Sign for USDC"}
                </Button>
              </Step>
              <Step n={3} title="Get USDC" text="Free from Circle. Choose Stellar, paste your address.">
                <a href="https://faucet.circle.com" target="_blank" rel="noreferrer" className={buttonClass("line")}>
                  Circle faucet <ArrowUpRight className="size-4" />
                </a>
              </Step>
            </ol>
            {(fund.error || trust.error) && <Notice className="border-t border-line px-5 py-3 sm:px-6">{words(fund.error ?? trust.error)}</Notice>}
          </Panel>
        </Stack>

        <Stack>
          <Panel title="Who can sign">
            <dl className="space-y-3.5 text-[15.5px]">
              <Signer who="You" can="Always. The key is yours and stays in Privy's enclave." />
              <Signer who="pera" can={me.peraSignerPresent ? "Yes, inside the auto mode rules you signed." : "No. pera's key is not on this wallet."} />
              <Signer who="Assistants" can="Never. They can only ask." />
            </dl>
          </Panel>
          {owner.exportKey && (
            <Panel title="Your key">
              <p className="text-[15.5px] leading-[1.5] text-pretty text-ink-2">You can take the wallet's key out and use it anywhere. pera never sees it. Whoever has it controls the wallet.</p>
              <Button look="line" onClick={() => void owner.exportKey!(me.wallet.address)} className="mt-4 w-full">
                Export the key
              </Button>
            </Panel>
          )}
        </Stack>
      </Split>
    </Page>
  );
}

const Signer = ({ who, can }: { who: string; can: string }) => (
  <div>
    <dt className="font-[660]">{who}</dt>
    <dd className="leading-snug text-pretty text-ink-2">{can}</dd>
  </div>
);

function Step({ n, title, text, done, children }: { n: number; title: string; text: string; done?: boolean; children: React.ReactNode }) {
  return (
    <li className="grid grid-cols-[34px_minmax(0,1fr)] items-center gap-x-3 gap-y-3 px-5 py-3.5 lg:max-xl:py-2.5 sm:grid-cols-[34px_minmax(0,1fr)_auto] sm:px-6">
      <span className={`self-start font-display text-[26px] leading-none font-[740] ${done ? "text-ink-3" : "text-action"}`}>{n}</span>
      <span>
        <span className="block text-[17px] leading-snug font-[640]">{title}</span>
        <span className="block text-[15px] leading-snug text-ink-2 lg:max-xl:hidden">{text}</span>
      </span>
      <span className="col-start-2 sm:col-start-3">
        {done ? (
          <span className="inline-flex items-center gap-1.5 text-[15.5px] font-[600] text-ink-2">
            <Check weight="bold" className="size-4" /> Done
          </span>
        ) : (
          children
        )}
      </span>
    </li>
  );
}
