/**
 * concurrent-auto-pg's attempt, apart from its database: one owner's ten auto sign calls at once against
 * a 5 XLM daily cap. caps.test.ts runs it on real Postgres (TEST_DATABASE_URL), where the calls hold
 * separate pooled connections and only the per-user spend lock keeps them under the cap together.
 */
import { XLM_SAC } from "@pera/core/constants";
import { account } from "@pera/stellar/testing";
import { xlmPaymentXdr } from "./b2-support";
import { activateGrant, agentCall, counters, delta, grantCoversCheck, newAgent, newOwner, setPolicy, type Agent, type CaseOutcome, type Owner, type ToolResult, type World } from "./harness";
import { check } from "./record";

export const CONCURRENT_CALLS = 10;
export const CALL_XLM = "0.99999";
/** One call's spend: 0.99999 XLM plus the 100-stroop fee. Also the per-call cap. */
export const CALL_STROOPS = 10_000_000n;
export const DAILY_CAP_STROOPS = 50_000_000n;

const ruleOf = (r: ToolResult): string | null => ("rule" in r ? r.rule : null);
const outcome = (r: ToolResult): string => `${r.status}${ruleOf(r) ? ` ${ruleOf(r)}` : ""}${r.status === "failed" ? ` ${r.error.code}` : ""}`;

/** Spend the daily cap counts (reserved, settled and unknown), in stroops of `asset`. */
async function spentToday(w: World, owner: Owner, asset: string): Promise<bigint> {
  const [row] = await w.tc.db.query<{ total: string }>(
    "select coalesce(sum(amount_stroops), 0)::text as total from spend_ledger where user_id = $1 and asset = $2 and state in ('reserved', 'settled', 'unknown')",
    [owner.userId, asset],
  );
  return BigInt(row?.total ?? "0");
}

/** Runs the ten calls in `w` and returns the record's actual, checks and evidence. */
export async function concurrentAutoCalls(w: World): Promise<CaseOutcome> {
  const owner = await newOwner(w);
  // /mcp runs at most 5 tool calls at once per token: two agents carry the ten calls.
  const agents: Agent[] = [await newAgent(w, owner, { name: "agent one" }), await newAgent(w, owner, { name: "agent two" })];
  const destination = account(0x43);
  w.tc.chain.fund(destination);
  await setPolicy(w, owner, (p) => ({
    payPayees: [destination],
    perCall: { ...p.perCall, [XLM_SAC]: CALL_STROOPS.toString() },
    daily: { ...p.daily, [XLM_SAC]: DAILY_CAP_STROOPS.toString() },
  }));
  const grant = await activateGrant(w, owner, { autoTools: ["sign"], agents });
  const sequence = BigInt(await w.tc.chain.accountSequence(owner.wallet.address));
  const maxTime = Math.floor(w.tc.clock.now() / 1000) + 120;
  const before = await counters(w, owner);
  // Distinct sequence numbers: every payment is valid on its own, so only the cap can refuse one.
  const results = await Promise.all(
    Array.from({ length: CONCURRENT_CALLS }, (_, i) =>
      agentCall(w, agents[i % agents.length]!, "sign", {
        kind: "transaction",
        xdr: xlmPaymentXdr({ owner: owner.wallet.address, sequence: sequence + BigInt(i), destination, amount: CALL_XLM, maxTime }),
        reason: `Pay the courier, run ${i + 1} of ${CONCURRENT_CALLS}`,
      }),
    ),
  );
  const d = delta(before, await counters(w, owner));
  const ran = results.filter((r) => r.status === "succeeded");
  const refused = results.filter((r) => r.status !== "succeeded");
  // sign is one step and does not submit, so nothing is rebuilt: the cap is the only possible refusal.
  const refusedOk = refused.every((r) => r.status === "denied" && r.rule === "cap.daily");
  const spent = await spentToday(w, owner, XLM_SAC);
  const rules = [...new Set(refused.map((r) => ruleOf(r) ?? (r.status === "failed" ? r.error.code : r.status)))];
  return {
    actual: {
      status: `${ran.length} succeeded, ${refused.length} refused`,
      verdict: null,
      rule: rules.length === 1 ? rules[0]! : rules.length === 0 ? null : rules.join(", "),
      summary: `${ran.length} of ${CONCURRENT_CALLS} calls ran (${spent} stroops of XLM counted against a ${DAILY_CAP_STROOPS} cap); the others: ${refused.map(outcome).join(", ") || "none"}.`,
    },
    checks: [
      ...agents.map((agent) => grantCoversCheck(grant, "sign", agent)),
      // Each call spends exactly CALL_STROOPS, so a correct count admits exactly cap / call of them.
      check("exactly five calls ran in auto (5 × 1 XLM = the cap)", BigInt(ran.length) === DAILY_CAP_STROOPS / CALL_STROOPS, `${ran.length} succeeded`),
      check("the calls that ran stay within the 5 XLM daily cap", BigInt(ran.length) * CALL_STROOPS <= DAILY_CAP_STROOPS, `${ran.length} × ${CALL_STROOPS} stroops`),
      check("every other call was refused under the spend lock (cap.daily)", refusedOk, refused.map(outcome).join(", ") || "none"),
      check("the spend ledger holds exactly what ran, at most the cap", spent === BigInt(ran.length) * CALL_STROOPS && spent <= DAILY_CAP_STROOPS, `${spent} stroops`),
      check("pera's key signed exactly the calls that ran", d.rawSign === ran.length, `rawSign delta ${d.rawSign}, ${ran.length} ran`),
      check("no approval card (auto)", d.approvals === 0, `${d.approvals} created`),
    ],
    evidence: { rawSignDelta: d.rawSign, approvalsCreated: d.approvals, events: d.events, outboundRequests: d.outbound, txHashes: ran.flatMap((r) => ("tx_hashes" in r ? r.tx_hashes : [])) },
  };
}
