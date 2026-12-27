import { ArrowUpRight } from "@phosphor-icons/react";
import NumberFlow from "@number-flow/react";
import { useMutation, useQueryClient } from "@tanstack/react-query";

import { useMe } from "@/lib/data";
import { num, USDC } from "@/lib/format";
import { useOwner } from "@/lib/owner";
import { checkedOwnerTx } from "@/lib/signing";
import { Button, buttonClass } from "@/ui/Button";
import { Copy, Notice, PageHead, Section, Skeleton } from "@/ui/kit";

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
    <>
      <PageHead title="Wallet" lead="A Stellar testnet account only you can sign for. The coins in it are for trying things out and have no value." />
      <div className="max-w-[760px] space-y-12">
        <div className="flex flex-wrap gap-x-14 gap-y-5">
          {[
            ["USDC", num(usdc?.amount)],
            ["XLM", num(me.balances?.xlm)],
          ].map(([code, v]) => (
            <p key={code} className="font-display text-[clamp(44px,6.4vw,72px)] leading-none font-[740] tracking-[-0.04em]">
              <NumberFlow locales="en-US" value={v as number} format={{ maximumFractionDigits: 2 }} /> <span className="font-sans text-[18px] font-[600] tracking-normal text-ink-2">{code}</span>
            </p>
          ))}
        </div>

        <Section title="Address">
          <div className="border-y border-line py-3">
            <p className="font-mono text-[14px] leading-[1.6] break-all">{me.wallet.address}</p>
            <div className="mt-2 -ml-3 flex flex-wrap">
              <Copy text={me.wallet.address} label="Copy address" />
              <a href={me.wallet.explorer} target="_blank" rel="noreferrer" className="inline-flex h-9 items-center gap-1.5 rounded-[9px] px-3 text-[14px] font-[620] text-ink-2 transition-colors hover:bg-ink/8 hover:text-ink">
                See it on Stellar Expert <ArrowUpRight className="size-4" />
              </a>
            </div>
          </div>
        </Section>

        <Section title="Fill it with test coins">
          <ol className="border-t border-line">
            <Step n={1} title="Get XLM" text="Test XLM pays the network fees." done={exists ? "Done" : null}>
              <Button onClick={() => fund.mutate()} disabled={fund.isPending}>
                {fund.isPending ? "Asking the faucet" : "Get test XLM"}
              </Button>
            </Step>
            <Step n={2} title="Accept USDC" text="A Stellar account has to agree to hold USDC once." done={usdc ? "Done" : null}>
              <Button onClick={() => trust.mutate()} disabled={!exists || trust.isPending}>
                {trust.isPending ? "Signing" : "Sign for USDC"}
              </Button>
            </Step>
            <Step n={3} title="Get USDC" text="Circle gives test USDC for free. Choose Stellar and paste your address.">
              <a href="https://faucet.circle.com" target="_blank" rel="noreferrer" className={buttonClass("line")}>
                Circle faucet <ArrowUpRight className="size-4" />
              </a>
            </Step>
          </ol>
          {(fund.error || trust.error) && <Notice className="mt-3">{words(fund.error ?? trust.error)}</Notice>}
        </Section>

        {owner.exportKey && (
          <Section title="Your key" note="You can take the wallet's key out and use it anywhere. pera never sees it. Whoever has it controls the wallet.">
            <Button look="line" onClick={() => void owner.exportKey!(me.wallet.address)}>
              Export the key
            </Button>
          </Section>
        )}
      </div>
    </>
  );
}

function Step({ n, title, text, done, children }: { n: number; title: string; text: string; done?: string | null; children: React.ReactNode }) {
  return (
    <li className="grid grid-cols-[28px_minmax(0,1fr)] items-center gap-x-3 gap-y-3 border-b border-line py-4 sm:grid-cols-[28px_minmax(0,1fr)_auto]">
      <span className="self-start font-display text-[19px] font-[740]">{n}</span>
      <span>
        <span className="block text-[17px] font-[640]">{title}</span>
        <span className="block text-[15px] text-ink-2">{text}</span>
      </span>
      <span className="col-start-2 sm:col-start-3">{done ? <span className="text-[16px] font-[600] text-ink-2">{done}</span> : children}</span>
    </li>
  );
}
