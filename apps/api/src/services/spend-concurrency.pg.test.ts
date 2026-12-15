// Real Postgres through postgres.js (plan 7): ten auto calls of one user at once, on separate pooled
// connections, against a 5 XLM daily cap. The spend lock (an advisory lock per user) must let them
// pass the cap one at a time. Runs only when TEST_DATABASE_URL is set (CI's Postgres service); the
// run works in its own schema and drops it afterwards.
import { randomUUID } from "node:crypto";
import { XLM_SAC, type Tool } from "@pera/core";
import {
  activateGrant,
  bootstrapUser,
  createAgentToken,
  createGrantDraft,
  endGrant,
  hashAgentToken,
  insertPolicy,
  listSpendByOperation,
  markGrantRecorded,
  migrate,
  openDb,
  type Db,
  type GrantEndReason,
} from "@pera/db";
import { TEST_DB_TIMEOUT_MS } from "@pera/db/testing";
import { buildGrantRules, grantRulesHash, type Policy, type RequestFacts } from "@pera/policy";
import { GRANT_DATA_NAME, txHashHex } from "@pera/stellar";
import { Account, Asset, Keypair, Networks, Operation, TransactionBuilder } from "@stellar/stellar-sdk";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import type { AppContext } from "../context";
import { buildTestContext, fakeServices, recordingEvents, type TestContext } from "../testing";
import { decimalAmount, inputBase } from "../tools/common";
import { decodeTx, txStep } from "../tools/steps";
import type { AgentCaller, ToolContext, ToolDefinition, ToolRegistry } from "../tools/types";
import { createApprovalsService } from "./approvals";
import { deploymentDefaultPolicy, loadUsage } from "./loaders";
import { createOperationsService } from "./operations";
import { createSigningService } from "./signing";
import type { GrantsService } from "./types";

const url = process.env.TEST_DATABASE_URL;

/** The same URL with search_path as a startup parameter, so every pooled connection works in `schema`. */
function inSchema(base: string, schema: string): string {
  const u = new URL(base);
  u.searchParams.set("search_path", schema);
  return u.toString();
}

type PayInput = { reason: string; client_request_id?: string | undefined; destination: string; amount: string };
type PayIntent = { destination: string; amount: string };

function paymentXdr(owner: string, sequence: string, intent: PayIntent, maxTime: number): string {
  return new TransactionBuilder(new Account(owner, sequence), { fee: "100", networkPassphrase: Networks.TESTNET, timebounds: { minTime: 0, maxTime } })
    .addOperation(Operation.payment({ destination: intent.destination, asset: Asset.native(), amount: intent.amount }))
    .build()
    .toXDR();
}

/** "sign": an XLM payment from the owner, valid 120 s, as a real txStep over the FakeChain. */
function paymentTool(): ToolDefinition<PayInput, PayIntent> {
  const facts = (tctx: ToolContext, intent: PayIntent): RequestFacts => ({ tool: "sign", kind: "transaction", effects: decodeTx(tctx, paymentXdr(tctx.owner.address, "0", intent, 0)) });
  return {
    name: "sign",
    title: "Test payment",
    description: "Pays XLM from the owner (test tool).",
    input: z.object({ ...inputBase, destination: z.string().min(1), amount: decimalAmount }),
    requestFacts: (input, tctx) => facts(tctx, { destination: input.destination, amount: input.amount }),
    resolve: async (input, tctx) => {
      const intent = { destination: input.destination, amount: input.amount };
      return { intent, facts: facts(tctx, intent) };
    },
    steps: () => ["payment"],
    async build(intent, _index, _done, tctx) {
      const sequence = await tctx.app.stellar.accountSequence(tctx.owner.address);
      const maxTime = Math.floor(tctx.app.clock.now() / 1000) + 120;
      const envelope = paymentXdr(tctx.owner.address, sequence, intent, maxTime);
      return txStep({
        tctx,
        label: "payment",
        kind: "payment",
        xdr: envelope,
        hashHex: txHashHex(envelope),
        effects: decodeTx(tctx, envelope),
        staleAt: maxTime * 1000,
        summary: [{ label: "Amount", value: `${intent.amount} XLM` }],
        warnings: [],
      });
    },
    cardTitle: (intent) => `Pay ${intent.amount} XLM`,
    finish: (intent) => ({ status: "succeeded", result: { paid: intent.amount } }),
  };
}

describe.skipIf(!url)("spend lock under real concurrency (TEST_DATABASE_URL)", () => {
  const schema = `pera_api_spend_${randomUUID().replaceAll("-", "").slice(0, 16)}`;
  let admin: Db | undefined;
  let pg: Db;
  let tc: TestContext;

  beforeAll(async () => {
    tc = await buildTestContext();
    admin = await openDb({ url: url! });
    await admin.exec(`create schema ${schema}`);
    pg = await openDb({ url: inSchema(url!, schema) });
    await migrate(pg);
    // Open the whole pool so the calls below really run on separate connections.
    await Promise.all(Array.from({ length: 10 }, () => pg.query("select pg_sleep(0.05)")));
  }, TEST_DB_TIMEOUT_MS);

  afterAll(async () => {
    await pg?.close();
    if (admin) {
      await admin.exec(`drop schema if exists ${schema} cascade`);
      await admin.close();
    }
    await tc?.close();
  }, TEST_DB_TIMEOUT_MS);

  /** An owner on `db` whose active grant lets the agent pay `dest` without asking, within `policy`. */
  async function autoOwner(db: Db, policyFor: (dest: string) => Policy): Promise<{ userId: string; caller: AgentCaller; dest: string }> {
    const now = new Date(tc.clock.now());
    const privyUserId = tc.privy.addUser();
    const w = tc.privy.createWallet(privyUserId);
    const { user } = await bootstrapUser(db, { privyUserId, wallet: { address: w.address, privyWalletId: w.id }, now });
    tc.chain.fund(w.address);
    const dest = Keypair.random().publicKey();
    tc.chain.fund(dest);
    const { token, secret } = await createAgentToken(db, { userId: user.id, name: "pg agent", expiresAt: null, now });
    const caller: AgentCaller = { userId: user.id, tokenId: token.id, tokenHash: hashAgentToken(secret), tokenName: token.name, client: null };

    const policy = policyFor(dest);
    await insertPolicy(db, { userId: user.id, rules: { ...policy, bridgeDestination: null }, now });
    const expiresAt = new Date(now.getTime() + 60 * 60 * 1000);
    const rules = buildGrantRules({ policy, wallet: w.address, signerId: tc.privy.signerId, agentTokenHashes: [caller.tokenHash], createdAt: now, expiresAt });
    const rulesHash = grantRulesHash(rules);
    const draft = await createGrantDraft(db, { userId: user.id, rules, rulesHash, signerId: tc.privy.signerId, expiresAt, now });
    expect(await markGrantRecorded(db, { id: draft.id, userId: user.id, manageDataTx: "0".repeat(64), now })).not.toBeNull();
    expect(await activateGrant(db, { id: draft.id, userId: user.id, now })).not.toBeNull();
    tc.chain.setData(w.address, GRANT_DATA_NAME, Buffer.from(rulesHash, "hex"));
    tc.privy.addSigner(w.id);
    return { userId: user.id, caller, dest };
  }

  it(
    "ten concurrent auto calls never pass the daily cap together",
    async () => {
      const ctx: AppContext = { ...tc.ctx, db: pg };
      const events = recordingEvents({ clock: tc.clock });
      const grants: GrantsService = fakeServices({
        grants: {
          async end(userId: string, id: string, reason: GrantEndReason) {
            await endGrant(pg, { id, userId, reason, now: new Date(tc.clock.now()) });
          },
        },
      }).grants;
      const tools = { sign: paymentTool() } as Partial<Record<Tool, ToolDefinition<any, any>>> as ToolRegistry;
      const signing = createSigningService(ctx, { grants, events });
      const approvals = createApprovalsService(ctx, { events, tools });
      const operations = createOperationsService(ctx, { events, grants, signing, approvals, tools });

      const base = deploymentDefaultPolicy(ctx);
      const cap = 50_000_000n; // 5 XLM a day
      const perCallSpend = 10_000_000n; // 0.99999 XLM + the 100-stroop fee
      const { userId, caller, dest } = await autoOwner(pg, (payee) => ({
        ...base,
        autoTools: ["sign"],
        payPayees: [payee],
        perCall: { ...base.perCall, [XLM_SAC]: perCallSpend.toString() },
        daily: { ...base.daily, [XLM_SAC]: cap.toString() },
      }));

      const results = await Promise.all(Array.from({ length: 10 }, () => operations.runTool(caller, "sign", { reason: "concurrency", destination: dest, amount: "0.99999" })));

      const succeeded = results.filter((r) => r.status === "succeeded");
      for (const r of results) {
        if (r.status === "succeeded") continue;
        // Refused under the lock (or, rebuilt after a stale sequence, no longer allowed): never more than the cap.
        const ok = (r.status === "denied" && r.rule === "cap.daily") || (r.status === "failed" && r.error.code === "step_not_allowed");
        expect(ok, JSON.stringify(r)).toBe(true);
      }
      expect(succeeded.length).toBeGreaterThan(0);
      expect(BigInt(succeeded.length) * perCallSpend).toBeLessThanOrEqual(cap);
      const usage = BigInt((await loadUsage(ctx, userId))[XLM_SAC] ?? "0");
      expect(usage).toBeLessThanOrEqual(cap);
      expect(usage).toBe(BigInt(succeeded.length) * perCallSpend);
      for (const r of results) {
        const states = (await listSpendByOperation(pg, userId, r.operation_id)).map((e) => e.state);
        expect(states.every((s) => s === (r.status === "succeeded" ? "settled" : "released")), `${r.status}: ${states.join(",")}`).toBe(true);
      }
    },
    TEST_DB_TIMEOUT_MS,
  );
});
