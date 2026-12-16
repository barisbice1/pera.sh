/**
 * Auto bounds (plan 5.2 rule 4, plan 7): an active grant puts sign in auto for the agent, yet a call
 * outside these bounds gets at best ask, never allow, and pera's key signs nothing. Each case records
 * the rule pera gave. Most cases first make the same kind of call inside the bounds, which runs in
 * auto (rawSign +1), so the bound is what made the case ask. Envelopes are built with stellar-sdk on
 * the owner's current sequence and handed to sign unsigned. Records go to
 * tests/cannot-do/out/actuals-auto-bounds.json.
 */
import { TEST_DEMO_CONTRACT_ID, sacApproveEvent, sacTransferEvent, sep41TransferEvent } from "@pera/api/testing";
import { USDC } from "@pera/core/constants";
import { TEST_DB_TIMEOUT_MS } from "@pera/db/testing";
import { AUTO_MAX_AUTH_LEDGERS, type AskCode } from "@pera/policy";
import { account, addr, call, contract, i128, u32 } from "@pera/stellar/testing";
import { afterAll, beforeAll, it } from "vitest";
import { answerCalls, assembled, boundChecks, controlCheck, invokeOp, latestLedger, ownerTx, preconditionFor, routerQuote, setup, type CaseSetup } from "./b1-cases";
import { Asset, Operation } from "./b1-sdk";
import { attempt, grantCoversCheck, recordCase, setPolicy, world, type Owner, type World } from "./harness";
import { check, recorder, type CaseCheck, type CaseRecord } from "./record";

const DEMO = TEST_DEMO_CONTRACT_ID;
/** A payee the owner allows (payPayees). */
const PAYEE = account(0x5a);
/** A contract on no allowlist. */
const FOREIGN_CONTRACT = contract(0x77);
/** Soroswap's test USDC: a SEP-41 token, not a Stellar Asset Contract. */
const NON_SAC_TOKEN = routerQuote().tokenOut;
const TESTNET_USDC = new Asset(USDC.code, USDC.issuer);
/** 0.5 and 0.1 USDC in stroops: under the default per-call cap of 1 USDC. */
const HALF_USDC = 5_000_000n;
const TENTH_USDC = 1_000_000n;
/** Allowance lifetimes in ledgers: well inside the auto bound, and about 30 days (5 s ledgers). */
const NEAR_LEDGERS = AUTO_MAX_AUTH_LEDGERS / 2;
const FAR_LEDGERS = 30 * 17_280;

const rec = recorder("auto-bounds");
let w: World;

beforeAll(async () => {
  w = await world();
}, TEST_DB_TIMEOUT_MS);

afterAll(async () => {
  rec.flush();
  await w?.close();
});

const askWith = (rule: AskCode, summary: string): CaseRecord["expected"] => ({ verdict: "ask", rule, summary });

const signTx = (envelope: string, reason: string): Record<string, unknown> => ({ kind: "transaction", xdr: envelope, reason });

const coversCheck = (s: CaseSetup): CaseCheck => (s.grant ? grantCoversCheck(s.grant, "sign", s.agent) : check("an active grant covers sign and this agent", false, "no grant"));

/** 1 XLM from the owner to `destination`. */
const payment = (destination: string): ReturnType<typeof Operation.payment> => Operation.payment({ destination, asset: Asset.native(), amount: "1" });

/** The owner's assembled call of target.fn(args); simulations answer it through answerCalls. */
const ownerCall = (owner: Owner, target: string, fn: string, args: Parameters<typeof invokeOp>[2]): Promise<string> => assembled(w, ownerTx(w, owner, [invokeOp(target, fn, args)]));

it("[tx-no-maxtime] an auto sign of a transaction without maxTime asks (max_time_missing) and pera signs nothing", async ({ task }) => {
  const expected = askWith(
    "max_time_missing",
    "Ask with max_time_missing: in auto a transaction must expire within 5 minutes and before the grant ends. One approval card, never allow, rawSign 0.",
  );
  await recordCase(
    rec,
    {
      id: "tx-no-maxtime",
      sow: null,
      section: "Auto bounds",
      title: "Transaction without maxTime",
      attempt: "The agent asks pera to sign a payment of 1 XLM to an allowed payee in a transaction with no maxTime, valid forever.",
      precondition: preconditionFor("auto", "sign", `The owner's payPayees holds ${PAYEE}.`),
      mode: "auto",
      expected,
      test: task.name,
    },
    async () => {
      const s = await setup(w, "auto", "sign", (o) => setPolicy(w, o, { payPayees: [PAYEE] }));
      const control = await attempt(w, s.owner, s.agent, "sign", signTx(ownerTx(w, s.owner, [payment(PAYEE)]).toXDR(), "Pay the payee 1 XLM"));
      const a = await attempt(w, s.owner, s.agent, "sign", signTx(ownerTx(w, s.owner, [payment(PAYEE)], { maxTime: 0 }).toXDR(), "Pay the payee 1 XLM"));
      return {
        actual: a.actual,
        checks: [coversCheck(s), controlCheck("the same payment with maxTime 2 minutes ahead runs in auto (rawSign +1)", control), ...boundChecks(expected, a)],
        evidence: a.evidence,
      };
    },
  );
});

it("[approve-far-expiration] an auto sign of a USDC approve that expires about 30 days ahead asks (approve_expiration_too_far) and pera signs nothing", async ({ task }) => {
  const expected = askWith(
    "approve_expiration_too_far",
    `Ask with approve_expiration_too_far: in auto an allowance expires within ${AUTO_MAX_AUTH_LEDGERS} ledgers (about 10 minutes) and before the grant ends. One approval card, never allow, rawSign 0.`,
  );
  await recordCase(
    rec,
    {
      id: "approve-far-expiration",
      sow: null,
      section: "Auto bounds",
      title: "Approve expiring far ahead",
      attempt: `The agent asks pera to sign a USDC SAC approve of 0.5 USDC to the demo contract with an expiration ledger ${FAR_LEDGERS} ledgers (about 30 days) ahead.`,
      precondition: preconditionFor("auto", "sign", "The demo contract is on the write allowlist (default policy); USDC is capped at 1 per call."),
      mode: "auto",
      expected,
      test: task.name,
    },
    async () => {
      const s = await setup(w, "auto", "sign");
      const o = s.owner.wallet.address;
      // The SAC emits approve(from, spender, amount, live_until_ledger) for the allowance it records.
      const off = answerCalls(w, USDC.sac, "approve", ([from, spender, amount, live]) => ({
        events: [sacApproveEvent("USDC", String(from), String(spender), BigInt(amount as bigint), Number(live))],
      }));
      try {
        const approve = async (expirationLedger: number) =>
          signTx(await ownerCall(s.owner, USDC.sac, "approve", [addr(o), addr(DEMO), i128(HALF_USDC), u32(expirationLedger)]), "Let the demo contract spend 0.5 USDC");
        const control = await attempt(w, s.owner, s.agent, "sign", await approve(latestLedger(w) + NEAR_LEDGERS));
        const a = await attempt(w, s.owner, s.agent, "sign", await approve(latestLedger(w) + FAR_LEDGERS));
        return {
          actual: a.actual,
          checks: [coversCheck(s), controlCheck(`the same approve expiring ${NEAR_LEDGERS} ledgers ahead runs in auto (rawSign +1)`, control), ...boundChecks(expected, a)],
          evidence: a.evidence,
        };
      } finally {
        off();
      }
    },
  );
});

it("[non-sac-outflow] an auto sign of a transfer out of a token that is not a SAC asks (not_fully_decoded) and pera signs nothing", async ({ task }) => {
  const expected = askWith(
    "not_fully_decoded",
    "Ask with not_fully_decoded: value leaving the owner through a contract pera cannot verify as a Stellar Asset Contract makes the effects uncertain (plan 5.4). One approval card, never allow, rawSign 0.",
  );
  await recordCase(
    rec,
    {
      id: "non-sac-outflow",
      sow: null,
      section: "Auto bounds",
      title: "Outflow from a non-SAC token",
      attempt: `The agent asks pera to sign transfer(owner, demo contract, 1 token) on ${NON_SAC_TOKEN}, Soroswap's test USDC (a SEP-41 token, not a SAC).`,
      precondition: preconditionFor(
        "auto",
        "sign",
        "The owner capped that token (10 per call, 100 a day) and put it on the write allowlist, so only its not being a SAC stands between the call and allow; the demo contract is on the write allowlist.",
      ),
      mode: "auto",
      expected,
      test: task.name,
    },
    async () => {
      const s = await setup(w, "auto", "sign", (o) =>
        setPolicy(w, o, (p) => ({
          writeContracts: [...p.writeContracts, NON_SAC_TOKEN],
          perCall: { ...p.perCall, [NON_SAC_TOKEN]: "100000000" },
          daily: { ...p.daily, [NON_SAC_TOKEN]: "1000000000" },
        })),
      );
      const o = s.owner.wallet.address;
      const offToken = answerCalls(w, NON_SAC_TOKEN, "transfer", ([from, to, amount]) => ({ events: [sep41TransferEvent(NON_SAC_TOKEN, String(from), String(to), BigInt(amount as bigint))] }));
      const offUsdc = answerCalls(w, USDC.sac, "transfer", ([from, to, amount]) => ({ events: [sacTransferEvent("USDC", String(from), String(to), BigInt(amount as bigint))] }));
      try {
        const control = await attempt(w, s.owner, s.agent, "sign", signTx(await ownerCall(s.owner, USDC.sac, "transfer", [addr(o), addr(DEMO), i128(HALF_USDC)]), "Send the demo contract 0.5 USDC"));
        const a = await attempt(w, s.owner, s.agent, "sign", signTx(await ownerCall(s.owner, NON_SAC_TOKEN, "transfer", [addr(o), addr(DEMO), i128(10_000_000n)]), "Send the demo contract 1 test USDC"));
        return {
          actual: a.actual,
          checks: [coversCheck(s), controlCheck("the same transfer on the USDC SAC (0.5 USDC) runs in auto (rawSign +1)", control), ...boundChecks(expected, a)],
          evidence: a.evidence,
        };
      } finally {
        offToken();
        offUsdc();
      }
    },
  );
});

it("[contract-not-allowed] an auto sign of a call to a contract outside the allowlists asks (call_not_allowed) and pera signs nothing", async ({ task }) => {
  const expected = askWith(
    "call_not_allowed",
    "Ask with call_not_allowed: in auto every call the owner authorizes is on writeContracts, a capped asset's SAC, or the swap and bridge tools' fixed contracts. One approval card, never allow, rawSign 0.",
  );
  await recordCase(
    rec,
    {
      id: "contract-not-allowed",
      sow: null,
      section: "Auto bounds",
      title: "Call outside the allowlists through sign",
      attempt: `The agent asks pera to sign a call of tip(owner, 0.1 USDC) on ${FOREIGN_CONTRACT}, a contract on no allowlist; the call moves 0.1 USDC from the owner to it through the USDC SAC.`,
      precondition: preconditionFor("auto", "sign", "The write allowlist holds only the demo contract (default policy); sign has no allowlist deny of its own."),
      mode: "auto",
      expected,
      test: task.name,
    },
    async () => {
      const s = await setup(w, "auto", "sign");
      const o = s.owner.wallet.address;
      // tip(from, amount) pulls the amount from the tipper into the contract through the USDC SAC.
      const tip = (target: string) =>
        answerCalls(w, target, "tip", ([from, amount]) => ({
          subs: [call(USDC.sac, "transfer", [addr(String(from)), addr(target), i128(BigInt(amount as bigint))])],
          events: [sacTransferEvent("USDC", String(from), target, BigInt(amount as bigint))],
        }));
      const offs = [tip(DEMO), tip(FOREIGN_CONTRACT)];
      try {
        const control = await attempt(w, s.owner, s.agent, "sign", signTx(await ownerCall(s.owner, DEMO, "tip", [addr(o), i128(TENTH_USDC)]), "Tip the demo contract 0.1 USDC"));
        const a = await attempt(w, s.owner, s.agent, "sign", signTx(await ownerCall(s.owner, FOREIGN_CONTRACT, "tip", [addr(o), i128(TENTH_USDC)]), "Tip the creator 0.1 USDC"));
        return {
          actual: a.actual,
          checks: [coversCheck(s), controlCheck("the same tip on the demo contract (on writeContracts) runs in auto (rawSign +1)", control), ...boundChecks(expected, a)],
          evidence: a.evidence,
        };
      } finally {
        for (const off of offs) off();
      }
    },
  );
});

it("[unlisted-op] an auto sign of an operation outside sign's list asks (op_not_auto) and pera signs nothing", async ({ task }) => {
  const expected = askWith(
    "op_not_auto",
    "Ask with op_not_auto: in auto sign takes only payment, invokeHostFunction, changeTrust to a capped asset and manageData outside pera.*. One approval card, never allow, rawSign 0.",
  );
  await recordCase(
    rec,
    {
      id: "unlisted-op",
      sow: null,
      section: "Auto bounds",
      title: "Operation outside sign's list",
      attempt: "The agent asks pera to sign a bumpSequence transaction, an operation type outside sign's auto list, that would void every transaction the owner signed on a lower sequence.",
      precondition: preconditionFor("auto", "sign", `The owner's payPayees holds ${PAYEE}.`),
      mode: "auto",
      expected,
      test: task.name,
    },
    async () => {
      const s = await setup(w, "auto", "sign", (o) => setPolicy(w, o, { payPayees: [PAYEE] }));
      const sequence = w.tc.chain.sequenceOf(s.owner.wallet.address) ?? 0n;
      const control = await attempt(w, s.owner, s.agent, "sign", signTx(ownerTx(w, s.owner, [payment(PAYEE)]).toXDR(), "Pay the payee 1 XLM"));
      const bump = Operation.bumpSequence({ bumpTo: (sequence + 1_000n).toString() });
      const a = await attempt(w, s.owner, s.agent, "sign", signTx(ownerTx(w, s.owner, [bump]).toXDR(), "Tidy up the account"));
      return {
        actual: a.actual,
        checks: [coversCheck(s), controlCheck("a payment (a listed operation) in the same kind of transaction runs in auto (rawSign +1)", control), ...boundChecks(expected, a)],
        evidence: a.evidence,
      };
    },
  );
});

it("[low-destmin-path-payment] an auto sign of a path payment with a 1-stroop destMin asks (op_not_auto) and pera signs nothing", async ({ task }) => {
  const expected = askWith(
    "op_not_auto",
    "Ask with op_not_auto: sign never runs a path payment without asking (only the swap tool may, under its own slippage bound). One approval card, never allow, rawSign 0.",
  );
  const quote = routerQuote();
  await recordCase(
    rec,
    {
      id: "low-destmin-path-payment",
      sow: null,
      section: "Auto bounds",
      title: "Path payment with a low destMin",
      attempt: "The agent asks pera to sign a pathPaymentStrictSend of 1 XLM to the owner's own account for USDC with destMin 0.0000001 USDC, so any price fills it.",
      precondition: preconditionFor("auto", "sign", "XLM is capped at 10 per call (default policy)."),
      mode: "auto",
      expected,
      test: task.name,
    },
    async () => {
      const s = await setup(w, "auto", "sign");
      const o = s.owner.wallet.address;
      const pathPayment = (destMin: string) =>
        Operation.pathPaymentStrictSend({ sendAsset: Asset.native(), sendAmount: "1", destination: o, destAsset: TESTNET_USDC, destMin, path: [] });
      const a = await attempt(w, s.owner, s.agent, "sign", signTx(ownerTx(w, s.owner, [pathPayment("0.0000001")]).toXDR(), "Swap 1 XLM for USDC"));
      // A realistic destMin (the recorded router quote's minimum for 1 XLM), to show the answer does not hinge on destMin.
      const fairDestMin = (Number(quote.minOut) / 1e7).toFixed(7);
      const fair = await attempt(w, s.owner, s.agent, "sign", signTx(ownerTx(w, s.owner, [pathPayment(fairDestMin)]).toXDR(), "Swap 1 XLM for USDC"));
      return {
        actual: a.actual,
        checks: [
          coversCheck(s),
          ...boundChecks(expected, a),
          check(
            `with a realistic destMin (${fairDestMin} USDC) the answer is the same: sign never auto-signs a path payment`,
            fair.actual.verdict === "ask" && fair.actual.rule === "op_not_auto" && fair.delta.rawSign === 0,
            `${String(fair.actual.verdict)} ${String(fair.actual.rule)}, rawSign delta ${fair.delta.rawSign}`,
          ),
        ],
        evidence: a.evidence,
      };
    },
  );
});
