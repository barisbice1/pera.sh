import { TEST_DB_TIMEOUT_MS } from "@pera/db/testing";
import { defaultPolicy } from "@pera/policy";
import { Account, Asset, Keypair, Networks, Operation, TransactionBuilder } from "@stellar/stellar-sdk";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { txHashHex } from "@pera/stellar";
import { decodeTx, ownerSorobanCall, signAndSubmit, txStep } from "../tools/steps";
import type { ToolContext } from "../tools/types";
import { activateTestGrant, buildTestContext, TEST_DEMO_CONTRACT_ID, type TestContext, type TestOwner } from "./index";

describe("buildTestContext", () => {
  let tc: TestContext;
  let owner: TestOwner;
  let tctx: ToolContext;

  beforeAll(async () => {
    tc = await buildTestContext();
    owner = await tc.createOwner({ usdc: "50000000" });
    tctx = { app: tc.ctx, owner: owner.wallet, operationId: "op-smoke", policy: defaultPolicy(), signal: new AbortController().signal };
  }, TEST_DB_TIMEOUT_MS);
  afterAll(async () => tc?.close());

  it("creates a funded owner with a USDC trustline and a DB wallet", async () => {
    const b = await tc.ctx.stellar.balances(owner.wallet.address);
    expect(b.exists).toBe(true);
    expect(b.classic.some((c) => c.code === "USDC" && c.amount === "50000000")).toBe(true);
    expect(owner.identityToken).toBeTruthy();
    expect((await tc.privy.verifyIdentityToken(owner.identityToken)).userId).toBe(owner.privyUserId);
  });

  it("runs an owner-signed classic payment through txStep and the FakeChain", async () => {
    const dest = Keypair.random().publicKey();
    tc.chain.fund(dest);
    const seq = await tc.ctx.stellar.accountSequence(owner.wallet.address);
    const nowSec = Math.floor(tc.clock.now() / 1000);
    const tx = new TransactionBuilder(new Account(owner.wallet.address, seq), { fee: "100", networkPassphrase: Networks.TESTNET, timebounds: { minTime: 0, maxTime: nowSec + 300 } })
      .addOperation(Operation.payment({ destination: dest, asset: Asset.native(), amount: "1" }))
      .build();
    const xdr = tx.toXDR();
    const step = txStep({ tctx, label: "payment", kind: "payment", xdr, hashHex: txHashHex(xdr), effects: decodeTx(tctx, xdr), staleAt: (nowSec + 300) * 1000, summary: [], warnings: [] });
    const outcome = await step.execute(owner.signer());
    expect(outcome.status).toBe("succeeded");
    expect(tc.chain.xlmOf(dest)).toBe(10_000n * 10_000_000n + 10_000_000n);
  });

  it("simulates, assembles, signs and submits an owner Soroban call", async () => {
    const call = await ownerSorobanCall(tctx, { contract: TEST_DEMO_CONTRACT_ID, fn: "ping", args: [] });
    expect(call.failed).toBe(false);
    const outcome = await signAndSubmit(tctx, owner.signer(), call.xdr, { kind: "write" });
    expect(outcome.status).toBe("succeeded");
    expect(tc.privy.rawSignCount).toBe(0);
  });

  it("gives the owner an active grant with the record on chain and pera's signer", async () => {
    const { caller } = await tc.createAgent(owner.userId);
    const { grant, rulesHash } = await activateTestGrant(tc, owner, { autoTools: ["pay"], agentTokenHashes: [caller.tokenHash] });
    expect(grant.status).toBe("active");
    expect(await tc.ctx.stellar.grantRecordHex(owner.wallet.address)).toBe(rulesHash);
    expect(await tc.privy.hasSigner(owner.wallet.privyWalletId, tc.privy.signerId)).toBe(true);
  });

  it("refuses pay fetches without a transport", async () => {
    const err = await tc.ctx.payFetch("http://demo.pera.test:4021/weather").catch((e: unknown) => e);
    expect(err).toMatchObject({ code: "pay_fetch_failed" });
    expect(String((err as { cause?: { code?: string } }).cause?.code ?? (err as Error).message)).toMatch(/no_network_in_tests|no network/);
  });

  it("rejects an IP-literal demo resource host at env parse time", async () => {
    const { parseApiEnv } = await import("../env");
    expect(() => parseApiEnv({ NODE_ENV: "test", DEMO_RESOURCE_URL: "http://127.0.0.1:4021/weather" })).toThrow(/DEMO_RESOURCE_URL/);
  });

  it("answers Iris fees and an empty message list by default", async () => {
    expect(await tc.ctx.iris.fees(27, 6)).toEqual([
      { finalityThreshold: 1000, minimumFee: 0 },
      { finalityThreshold: 2000, minimumFee: 0 },
    ]);
    expect(await tc.ctx.iris.messages(27, "ab".repeat(32))).toEqual([]);
  });
});
