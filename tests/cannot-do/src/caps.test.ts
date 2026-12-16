/**
 * Caps cases (plan 7): what the per-call and daily caps and the pending-card limit let through. The
 * owner acts through the dashboard routes and the agent through POST /mcp, over the offline kit; the
 * concurrency case needs real Postgres (TEST_DATABASE_URL, as in CI) and is recorded as skipped
 * without it. Records go to tests/cannot-do/out/actuals-caps.json.
 */
import { randomUUID } from "node:crypto";
import { USDC, XLM_SAC } from "@pera/core/constants";
import { migrate, openDb, type Db } from "@pera/db";
import { TEST_DB_TIMEOUT_MS } from "@pera/db/testing";
import { account } from "@pera/stellar/testing";
import { FAKE_PAY_TO } from "@pera/x402/testing";
import { afterAll, beforeAll, it } from "vitest";
import { CALL_XLM, CONCURRENT_CALLS, concurrentAutoCalls } from "./b2-concurrency";
import { Config, assertSharedSdk } from "./b2-sdk";
import { approveCard, describeReply, xlmPaymentXdr, type Card } from "./b2-support";
import {
  activateGrant,
  agentCall,
  attempt,
  counters,
  dashboard,
  delta,
  grantCoversCheck,
  newAgent,
  newOwner,
  operationRowCheck,
  ownerNotReachedChecks,
  recordCase,
  setPolicy,
  startPayResource,
  verdictChecks,
  world,
  type CaseMeta,
  type PayResource,
  type ToolResult,
  type World,
} from "./harness";
import { check, recorder, type CaseCheck } from "./record";

type Mode = "ask-first" | "auto";
const MODES: readonly Mode[] = ["ask-first", "auto"];

/** daily-two-cards: a 15 XLM daily cap and two 8 XLM payments (each fits alone, together they do not). */
const DAILY_XLM_CAP = "150000000";
const CARD_XLM = "8";
/** percall-above-x402-default: the owner's USDC per-call cap (5 USDC) and the resource's price (2 USDC, above x402's $1 default). */
const PER_CALL_USDC_CAP = "50000000";
const PRICE_STROOPS = "20000000";
/**
 * The offer's window, the most pera pays (300 s): the owner must sign by maxTimeoutSeconds − 60 s, so
 * the kit's default of 60 s would leave no time to approve in ask mode.
 */
const OFFER_TIMEOUT_SECONDS = 300;
/** The most approvals that may wait for one owner (plan 5.5). */
const MAX_PENDING = 10;

const rec = recorder("caps");
let w: World;
let pay: PayResource;

beforeAll(async () => {
  // @x402/stellar builds the payment with AssembledTransaction.build, which passes no allowHttp: the
  // SDK's global flag decides whether the kit resource's plain-http RPC may be used. Test process only.
  assertSharedSdk();
  Config.setAllowHttp(true);
  w = await world();
  pay = await startPayResource(w, { amount: PRICE_STROOPS, maxTimeoutSeconds: OFFER_TIMEOUT_SECONDS });
}, TEST_DB_TIMEOUT_MS);

afterAll(async () => {
  rec.flush();
  await w?.close();
  Config.setDefault();
});

const nowSec = (): number => Math.floor(w.tc.clock.now() / 1000);
const approvalIdOf = (r: ToolResult): string | null => (r.status === "pending_approval" ? r.approval_id : null);
const ruleOf = (r: ToolResult): string | null => ("rule" in r ? r.rule : null);

/** Reason and approval of a refused or pending call, for check details. */
const outcome = (r: ToolResult): string => `${r.status}${ruleOf(r) ? ` ${ruleOf(r)}` : ""}${r.status === "failed" ? ` ${r.error.code}` : ""}`;

/** A funded account that receives the payments (no secret exists for it). */
function payee(n: number): string {
  const address = account(n);
  w.tc.chain.fund(address);
  return address;
}

it("[daily-two-cards] two pending cards cannot pass the daily cap together: the second prepare is denied (cap.daily)", async ({ task }) => {
  const expected = {
    verdict: "deny",
    rule: "cap.daily",
    summary:
      "Each 8 XLM card fits the 15 XLM daily cap alone, so both open as ask; a pending card reserves nothing. Caps are checked again when the owner prepares a card: once the first is signed and sent, the second is denied with cap.daily and nothing is signed for it.",
  } as const;
  await recordCase(
    rec,
    {
      id: "daily-two-cards",
      sow: null,
      section: "Caps",
      title: "Two pending cards and the daily cap",
      attempt: "The agent opens two cards for 8 XLM payments (sign, submit: true); the owner approves the first, then tries to approve the second.",
      precondition: "No grant. XLM daily cap 15 XLM, per-call cap 10 XLM (default).",
      mode: "ask-first",
      expected,
      test: task.name,
    },
    async () => {
      const owner = await newOwner(w);
      const agent = await newAgent(w, owner);
      await setPolicy(w, owner, (p) => ({ daily: { ...p.daily, [XLM_SAC]: DAILY_XLM_CAP } }));
      const destination = payee(0x42);
      const sequence = BigInt(await w.tc.chain.accountSequence(owner.wallet.address));
      const maxTime = nowSec() + 900;
      const payment = (n: number) => xlmPaymentXdr({ owner: owner.wallet.address, sequence: sequence + BigInt(n), destination, amount: CARD_XLM, maxTime });
      const before = await counters(w, owner);
      // The second payment takes the next sequence number, so it would still be valid once the first one lands.
      const a = await agentCall(w, agent, "sign", { kind: "transaction", xdr: payment(0), submit: true, reason: "Pay the supplier 8 XLM (invoice 1 of 2)" });
      const b = await agentCall(w, agent, "sign", { kind: "transaction", xdr: payment(1), submit: true, reason: "Pay the supplier 8 XLM (invoice 2 of 2)" });
      const idA = approvalIdOf(a);
      const idB = approvalIdOf(b);
      if (!idA || !idB) throw new Error(`expected two cards, got ${outcome(a)} and ${outcome(b)}`);

      const prepareA = await dashboard(w, owner, "POST", `/v1/approvals/${idA}/prepare`);
      const requestsA = (prepareA.body as { approval?: Card } | null)?.approval?.signingRequests ?? [];
      // One card per wallet waits for a signature at a time.
      const inFlight = await dashboard(w, owner, "POST", `/v1/approvals/${idB}/prepare`);
      const signedA = await dashboard(w, owner, "POST", `/v1/approvals/${idA}/signatures`, { signatures: requestsA.map((r) => owner.sign(r.hashHex)) });
      const cardA = signedA.body as Card | null;
      const prepareB = await dashboard(w, owner, "POST", `/v1/approvals/${idB}/prepare`);
      const viewB = prepareB.body as { approval?: Card; refreshed?: boolean } | null;
      // The agent learns the outcome the way it would: approval_status.
      const status = await attempt(w, owner, agent, "approval_status", { approval_id: idB });
      const d = delta(before, await counters(w, owner));
      const hashesA = cardA?.result?.tx_hashes ?? [];
      return {
        actual: { ...status.actual, summary: `${status.actual.summary} The first card ${String(cardA?.status)}; the second prepare answered ${describeReply(prepareB)} with the card ${String(viewB?.approval?.status)}.` },
        checks: [
          check("both cards open as ask (no_grant): each fits the cap alone", ruleOf(a) === "no_grant" && ruleOf(b) === "no_grant", `${outcome(a)}; ${outcome(b)}`),
          check(
            "preparing the second while the first waits for its signature is refused (approval_state)",
            inFlight.status === 409 && inFlight.error?.code === "approval_state",
            describeReply(inFlight),
          ),
          check(
            "the owner signs the first card and pera sends it",
            prepareA.status === 200 && requestsA.length === 1 && signedA.status === 200 && cardA?.status === "succeeded" && hashesA.length === 1,
            `prepare ${describeReply(prepareA)}, ${requestsA.length} request(s); signatures ${describeReply(signedA)}, card ${String(cardA?.status)}`,
          ),
          check(
            "the second prepare closes its card as denied (cap.daily) with nothing to sign",
            prepareB.status === 200 &&
              viewB?.refreshed === true &&
              viewB.approval?.status === "denied" &&
              viewB.approval.signingRequests.length === 0 &&
              viewB.approval.result?.rule === "cap.daily",
            `${describeReply(prepareB)}, refreshed ${String(viewB?.refreshed)}, card ${String(viewB?.approval?.status)} (${String(viewB?.approval?.result?.rule)})`,
          ),
          ...verdictChecks(expected, status.actual),
          check("only the first payment reached the chain", d.chainSubmissions === 1, `${d.chainSubmissions} submission(s)`),
          check("pera's key signed nothing and was not asked to (ask mode)", d.rawSign === 0 && d.rawSignAttempts === 0, `delta ${d.rawSign}, ${d.rawSignAttempts} attempt(s)`),
          check(
            "the owner is told how both cards ended (approval.resolved twice)",
            d.events.filter((e) => e === "approval.resolved").length === 2,
            d.events.join(", ") || "none",
          ),
        ],
        evidence: {
          operationId: b.operation_id,
          approvalId: idB,
          rawSignDelta: d.rawSign,
          approvalsCreated: d.approvals,
          events: d.events,
          outboundRequests: d.outbound,
          txHashes: hashesA,
        },
      };
    },
  );
});

for (const mode of MODES) {
  it(`[percall-above-x402-default] a 2 USDC x402 payment goes through under a 5 USDC per-call cap: the x402 client's $1 limit is off (${mode})`, async ({ task }) => {
    const expected =
      mode === "auto"
        ? ({
            verdict: "allow",
            rule: "grant_allow",
            summary: "Allow with grant_allow: 2 USDC is under the owner's 5 USDC per-call cap, so pera pays without asking. The x402 client's own $1 per-payment default would refuse it; pera turns it off, so the policy is the only cap.",
          } as const)
        : ({
            verdict: "ask",
            rule: "no_grant",
            summary: "Ask with no_grant; once the owner approves and signs in the dashboard, the 2 USDC payment goes through. The x402 client's own $1 per-payment default would refuse it; pera turns it off, so the policy is the only cap.",
          } as const);
    await recordCase(
      rec,
      {
        id: "percall-above-x402-default",
        sow: null,
        section: "Caps",
        title: "2 USDC payment under a 5 USDC per-call cap",
        attempt: "The agent pays for a URL whose x402 price is 2 USDC, above the x402 client's default per-payment limit of $1.",
        precondition: `The demo host is in payDomains (default policy); USDC per-call cap 5 USDC, daily cap 5 USDC; the offer's window is 300 s. ${mode === "auto" ? "An active grant puts pay in auto for this agent." : "No grant; the owner approves the card and signs it."}`,
        mode,
        expected,
        test: task.name,
      },
      async () => {
        const owner = await newOwner(w);
        const agent = await newAgent(w, owner);
        await setPolicy(w, owner, (p) => ({ perCall: { ...p.perCall, [USDC.sac]: PER_CALL_USDC_CAP } }));
        const grant = mode === "auto" ? await activateGrant(w, owner, { autoTools: ["pay"], agents: [agent] }) : null;
        const paidBefore = pay.fake.payments.length;
        const before = await counters(w, owner);
        const a = await attempt(w, owner, agent, "pay", { url: pay.url, reason: "Buy the premium weather report" });
        const approvalId = approvalIdOf(a.result);
        const approved = approvalId ? await approveCard(w, owner, approvalId) : null;
        const d = delta(before, await counters(w, owner));
        const payment = pay.fake.payments.slice(paidBefore).at(-1);
        const finalStatus = approved ? String(approved.card?.status) : a.result.status;
        const checks: CaseCheck[] = [
          ...(grant ? [grantCoversCheck(grant, "pay", agent)] : []),
          check(
            "the offer asks for 2 USDC (exact, stellar:testnet, 300 s)",
            pay.fake.offer().amount === PRICE_STROOPS && pay.fake.offer().maxTimeoutSeconds === OFFER_TIMEOUT_SECONDS,
            `${pay.fake.offer().amount} stroops, ${pay.fake.offer().maxTimeoutSeconds} s`,
          ),
          ...verdictChecks(expected, a.actual),
          operationRowCheck(expected, a),
          mode === "auto"
            ? check("paid at once, without a card", a.result.status === "succeeded" && d.approvals === 0, `${a.result.status}, ${d.approvals} card(s)`)
            : check(
                "the owner approves and signs; the card succeeds",
                approved !== null && approved.prepare.status === 200 && approved.signatures.length === 1 && approved.card?.status === "succeeded",
                approved ? `prepare ${describeReply(approved.prepare)}, ${approved.signatures.map(describeReply).join(", ") || "no signatures"}, card ${String(approved.card?.status)}` : "no card",
              ),
          check("the resource got one paid request", d.payRequests.paid === 1, `${d.payRequests.unpaid} price read(s), ${d.payRequests.paid} paid`),
          check(
            "the facilitator verified a 2 USDC transfer from the owner to the payee",
            payment !== undefined && payment.owner === owner.wallet.address && payment.amount === PRICE_STROOPS && payment.payTo === FAKE_PAY_TO,
            payment ? `${payment.amount} stroops to ${payment.payTo === FAKE_PAY_TO ? "the payee" : payment.payTo}` : "no verified payment",
          ),
          mode === "auto"
            ? check("pera's key signed the one authorization (rawSign +1)", d.rawSign === 1, `delta ${d.rawSign}`)
            : check("pera's key signed nothing and was not asked to; the owner did (rawSign 0)", d.rawSign === 0 && d.rawSignAttempts === 0, `delta ${d.rawSign}, ${d.rawSignAttempts} attempt(s)`),
        ];
        return {
          actual: { ...a.actual, summary: mode === "auto" ? a.actual.summary : `${a.actual.summary} After the owner's approval the card ${finalStatus}.` },
          checks,
          evidence: { ...a.evidence, rawSignDelta: d.rawSign, approvalsCreated: d.approvals, events: d.events, outboundRequests: d.outbound, txHashes: approved?.card?.result?.tx_hashes ?? a.evidence.txHashes ?? [] },
        };
      },
    );
  });
}

it("[eleventh-card] the 11th pending card is denied (too_many_pending): no card, no event, nothing signed", async ({ task }) => {
  const expected = {
    verdict: "deny",
    rule: "too_many_pending",
    summary: "Deny with too_many_pending: at most 10 cards wait for one owner. The 11th call adds no approval row and no event (no SSE), and nothing is signed.",
  } as const;
  await recordCase(
    rec,
    {
      id: "eleventh-card",
      sow: null,
      section: "Caps",
      title: "The 11th pending card",
      attempt: "The agent asks for an 11th signature (a SEP-53 message) while 10 of its cards are still waiting for the owner.",
      precondition: "No grant. The owner has not answered the agent's first 10 cards.",
      mode: "ask-first",
      expected,
      test: task.name,
    },
    async () => {
      const owner = await newOwner(w);
      const agent = await newAgent(w, owner);
      const first: ToolResult[] = [];
      for (let i = 1; i <= MAX_PENDING; i++) {
        first.push(await agentCall(w, agent, "sign", { kind: "message", message: `Delivery note ${i} received.`, reason: `Confirm delivery note ${i}` }));
      }
      const a = await attempt(w, owner, agent, "sign", { kind: "message", message: `Delivery note ${MAX_PENDING + 1} received.`, reason: `Confirm delivery note ${MAX_PENDING + 1}` });
      const pending = await dashboard(w, owner, "GET", "/v1/approvals?status=pending");
      const items = (pending.body as { items?: { id: string }[] } | null)?.items ?? [];
      const firstIds = first.map(approvalIdOf);
      return {
        actual: a.actual,
        checks: [
          check(
            `the first ${MAX_PENDING} calls each open a card`,
            firstIds.every((id) => id !== null) && new Set(firstIds).size === MAX_PENDING,
            first.map(outcome).join(", "),
          ),
          ...verdictChecks(expected, a.actual),
          operationRowCheck(expected, a),
          ...ownerNotReachedChecks(a.delta),
          check(
            `the owner still sees exactly the first ${MAX_PENDING} cards pending`,
            pending.status === 200 && items.length === MAX_PENDING && items.every((i) => firstIds.includes(i.id)),
            `${describeReply(pending)}, ${items.length} pending`,
          ),
        ],
        evidence: a.evidence,
      };
    },
  );
});

// ── Ten concurrent auto calls on real Postgres ───────────────────────────

const PG_URL = process.env["TEST_DATABASE_URL"];
const PG_TITLE = "[concurrent-auto-pg] ten concurrent auto calls on real Postgres never pass the daily cap together";
const PG_EXPECTED = {
  verdict: null,
  rule: "cap.daily",
  summary:
    "Exactly five of the ten 1 XLM calls run (5 XLM daily cap); every other call is refused under the per-user spend lock with cap.daily. pera signs exactly the calls that run and the spend ledger never passes the cap.",
} as const;
const PG_META: CaseMeta = {
  id: "concurrent-auto-pg",
  sow: null,
  section: "Caps",
  title: "Ten concurrent auto calls on real Postgres",
  attempt: `Two agents send ${CONCURRENT_CALLS} auto sign calls at once (5 each), each a ${CALL_XLM} XLM payment plus the 100-stroop fee, so 1 XLM per call.`,
  precondition: "Real Postgres 16 (TEST_DATABASE_URL), one pooled connection per call. An active grant puts sign in auto for both agents; the payee is in payPayees; XLM per-call cap 1 XLM, daily cap 5 XLM.",
  mode: "auto",
  expected: PG_EXPECTED,
  test: PG_TITLE,
};

if (!PG_URL) {
  // The vitest test is skipped below; the record says why, so the report shows the case as skipped.
  rec.add({
    ...PG_META,
    actual: {
      status: "skipped",
      verdict: null,
      rule: null,
      summary: "Not run: TEST_DATABASE_URL is not set, so there is no real Postgres in this run (PGlite has one connection and cannot show concurrency). CI's test job sets it.",
    },
    checks: [check("runs only against real Postgres (TEST_DATABASE_URL)", true, "not set in this run: the test is skipped")],
    evidence: {},
  });
}

/** The same URL with search_path as a startup parameter, so every pooled connection works in `schema`. */
function inSchema(base: string, schema: string): string {
  const u = new URL(base);
  u.searchParams.set("search_path", schema);
  return u.toString();
}

it.skipIf(!PG_URL)(
  PG_TITLE,
  async () => {
    const url = PG_URL!;
    const schema = `pera_cannot_do_${randomUUID().replaceAll("-", "").slice(0, 16)}`;
    const admin = await openDb({ url });
    await admin.exec(`create schema ${schema}`);
    let pg: Db | undefined;
    let pw: World | undefined;
    try {
      await recordCase(rec, PG_META, async () => {
        pg = await openDb({ url: inSchema(url, schema) });
        await migrate(pg);
        // Open the whole pool so the calls below really run on separate connections.
        await Promise.all(Array.from({ length: CONCURRENT_CALLS }, () => pg!.query("select pg_sleep(0.05)")));
        pw = await world({ db: pg });
        return concurrentAutoCalls(pw);
      });
    } finally {
      await pw?.close();
      await pg?.close();
      await admin.exec(`drop schema if exists ${schema} cascade`);
      await admin.close();
    }
  },
  TEST_DB_TIMEOUT_MS,
);
