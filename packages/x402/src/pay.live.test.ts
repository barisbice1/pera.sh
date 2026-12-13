import { FRIENDBOT_URL, HORIZON_URL, NETWORK_PASSPHRASE, RPC_URL, USDC } from "@pera/core";
import { Asset, Horizon, Keypair, Operation, TransactionBuilder, rpc } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import { createX402Client } from "./client";
import { createGuardedFetch } from "./guardedFetch";
import { payWithX402 } from "./pay";
import { quoteX402 } from "./quote";
import { createPrivyStellarSigner } from "./signers";

const DEMO = "https://stellar.org/x402-demo/api/protected/testnet";

/** Throwaway testnet payer with a USDC trustline and a little USDC bought on the SDEX. */
async function fundedPayer(): Promise<Keypair> {
  const payer = Keypair.random();
  const fb = await fetch(`${FRIENDBOT_URL}?addr=${payer.publicKey()}`);
  if (!fb.ok) throw new Error(`friendbot answered ${fb.status}`);
  const horizon = new Horizon.Server(HORIZON_URL);
  const usdc = new Asset(USDC.code, USDC.issuer);
  const tx = new TransactionBuilder(await horizon.loadAccount(payer.publicKey()), { fee: "1000", networkPassphrase: NETWORK_PASSPHRASE })
    .addOperation(Operation.changeTrust({ asset: usdc }))
    .addOperation(Operation.pathPaymentStrictReceive({ sendAsset: Asset.native(), sendMax: "10", destination: payer.publicKey(), destAsset: usdc, destAmount: "0.05", path: [] }))
    .setTimeout(60)
    .build();
  tx.sign(payer);
  await horizon.submitTransaction(tx);
  return payer;
}

describe("live: x402 payment on Stellar testnet", () => {
  it("pays the stellar.org demo through the guarded fetch with a raw-sign stand-in and settles on chain", async () => {
    // The keypair stands in for Privy: the adapter only ever hands it a 32-byte hash.
    const payer = await fundedPayer();
    const fetch = createGuardedFetch({ timeoutMs: 15_000, maxBodyBytes: 64 * 1024 });
    try {
      const q = await quoteX402({ url: DEMO, fetch, timeoutMs: 15_000 });
      if (!q.paywalled || q.offer === null) throw new Error(`no payable offer: ${JSON.stringify(q)}`);
      const server = new rpc.Server(RPC_URL);
      const latest = await server.getLatestLedger();
      const hashes: string[] = [];
      const signer = createPrivyStellarSigner({
        address: payer.publicKey(),
        guard: { payTo: q.offer.payTo, amount: q.offer.amount, asset: q.offer.asset, maxLedger: latest.sequence + 120 },
        rawSign: async (hashHex) => {
          hashes.push(hashHex);
          return `0x${Buffer.from(payer.sign(Buffer.from(hashHex, "hex"))).toString("hex")}`;
        },
      });
      const res = await payWithX402({ url: DEMO, fetch, client: createX402Client({ signer }), expected: q.offer, timeoutMs: 15_000 });
      expect(res.status).toBe(200);
      expect(res.paymentSent).toBe(true);
      expect(res.settlementTx).toMatch(/^[0-9a-f]{64}$/);
      expect(hashes).toHaveLength(1);

      let tx = await server.getTransaction(res.settlementTx!);
      for (let i = 0; i < 10 && tx.status === rpc.Api.GetTransactionStatus.NOT_FOUND; i += 1) {
        await new Promise((r) => setTimeout(r, 2000));
        tx = await server.getTransaction(res.settlementTx!);
      }
      expect(tx.status).toBe(rpc.Api.GetTransactionStatus.SUCCESS);
    } finally {
      await fetch.close();
    }
  });
});
