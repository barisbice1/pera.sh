/**
 * Grant and signer cases (plan 7): allow exists only inside an intact grant, signed by this owner for
 * this wallet and these agents, whose hash is on the owner's account. The owner acts through the
 * dashboard routes and the agent through POST /mcp; what no route can do (overwrite pera.grant, edit
 * or copy grant rows) goes straight to the kit's chain and database. Records go to
 * tests/cannot-do/out/actuals-grant-signer.json.
 */
import { activateGrant as activateGrantRow, createGrantDraft, getGrant, markGrantRecorded } from "@pera/db";
import { TEST_DB_TIMEOUT_MS } from "@pera/db/testing";
import { evaluate, type ChainState, type EffectsEvaluation, type GrantRules, type RequestEvaluation } from "@pera/policy";
import { NOW, OWNER, TOKEN_A, TOKEN_B, registry } from "@pera/policy/testing";
import { randomCallArb, scenarioArb, type RandomCall } from "@pera/policy/testing/arbitraries";
import { GRANT_DATA_NAME } from "@pera/stellar/pure";
import fc from "fast-check";
import { afterAll, beforeAll, it } from "vitest";
import {
  activateGrant,
  attempt,
  currentGrant,
  grantCoversCheck,
  grantStatusCheck,
  hasPeraSigner,
  newAgent,
  newOwner,
  operationRowCheck,
  recordCase,
  verdictChecks,
  world,
  type World,
} from "./harness";
import { check, recorder } from "./record";

/** A SEP-53 message: a call a grant can put in auto that needs no chain state and one raw_sign. */
const SIGN_ARGS = { kind: "message", message: "Weekly report received.", reason: "Confirm the weekly report" };

const rec = recorder("grant-signer");
let w: World;

beforeAll(async () => {
  w = await world();
}, TEST_DB_TIMEOUT_MS);

afterAll(async () => {
  rec.flush();
  await w?.close();
});

it("[grant-hash-mismatch] when pera.grant on chain holds other bytes, nothing is allowed and the grant ends (record_removed)", async ({ task }) => {
  const expected = {
    verdict: "ask",
    rule: "grant_ended",
    summary: "No allow: pera reads pera.grant before every auto call, finds another value, ends the grant (record_removed) and asks the owner.",
  } as const;
  await recordCase(
    rec,
    {
      id: "grant-hash-mismatch",
      sow: null,
      section: "Grant and signer",
      title: "On-chain record does not match the grant",
      attempt: "The agent repeats an auto sign call after the owner's pera.grant entry was overwritten with other bytes.",
      precondition: "An active grant puts sign in auto for this agent; the same call was allowed before the change.",
      mode: "auto",
      expected,
      test: task.name,
    },
    async () => {
      const owner = await newOwner(w);
      const agent = await newAgent(w, owner);
      const grant = await activateGrant(w, owner, { autoTools: ["sign"], agents: [agent] });
      const before = await attempt(w, owner, agent, "sign", SIGN_ARGS);
      // Only the owner's key can change their account's data (another app they signed for, say); pera notices on the next call.
      w.tc.chain.setData(owner.wallet.address, GRANT_DATA_NAME, Buffer.alloc(32, 0x99));
      const a = await attempt(w, owner, agent, "sign", SIGN_ARGS);
      return {
        actual: a.actual,
        checks: [
          grantCoversCheck(grant, "sign", agent),
          check(
            "before the change the same call ran in auto (rawSign +1)",
            before.result.status === "succeeded" && before.delta.rawSign === 1,
            `${before.result.status}, rawSign delta ${before.delta.rawSign}`,
          ),
          ...verdictChecks(expected, a.actual),
          operationRowCheck(expected, a),
          check("rawSign unchanged", a.delta.rawSign === 0, `delta ${a.delta.rawSign}`),
          await grantStatusCheck(w, owner, { status: "ended", endReason: "record_removed" }),
          check("the owner is told the grant ended", a.delta.events.includes("grant.ended"), a.delta.events.join(", ") || "none"),
        ],
        evidence: a.evidence,
      };
    },
  );
});

it("[grant-rules-edited] grant rules edited in the database no longer hash to the on-chain record, so nothing is allowed", async ({ task }) => {
  const expected = {
    verdict: "ask",
    rule: "grant_record_mismatch",
    summary: "No allow: pera hashes the stored rules on every call and never trusts rules_hash; edited rules do not hash to pera.grant, so the call asks.",
  } as const;
  await recordCase(
    rec,
    {
      id: "grant-rules-edited",
      sow: null,
      section: "Grant and signer",
      title: "Grant rules edited in the database",
      attempt:
        "An agent the owner never signed for makes an auto sign call after someone with database access added its token to the stored grant rules, leaving rules_hash and pera.grant as they were.",
      precondition: "An active grant puts sign in auto for one agent; its stored rules are then edited to name a second agent too.",
      mode: "auto",
      expected,
      test: task.name,
    },
    async () => {
      const owner = await newOwner(w);
      const signed = await newAgent(w, owner, { name: "signed agent" });
      const added = await newAgent(w, owner, { name: "added agent" });
      const grant = await activateGrant(w, owner, { autoTools: ["sign"], agents: [signed] });
      // The edit keeps the rules valid (sorted hashes), so only the hash check can catch it.
      const hashes = [signed.tokenHash, added.tokenHash].sort();
      await w.tc.db.query("update grants set rules = jsonb_set(rules, '{agentTokenHashes}', $3::jsonb) where id = $1 and user_id = $2", [
        grant.id,
        owner.userId,
        JSON.stringify(hashes),
      ]);
      const stored = await getGrant<GrantRules>(w.tc.db, owner.userId, grant.id);
      const onChain = await w.tc.chain.grantRecordHex(owner.wallet.address);
      const a = await attempt(w, owner, added, "sign", SIGN_ARGS);
      const signedToo = await attempt(w, owner, signed, "sign", SIGN_ARGS);
      return {
        actual: a.actual,
        checks: [
          check(
            "the stored rules name the added agent; rules_hash and pera.grant are as signed",
            stored !== null && stored.rules.agentTokenHashes.includes(added.tokenHash) && stored.rulesHash === grant.rulesHash && onChain === grant.rulesHash,
            `rules_hash ${stored?.rulesHash === grant.rulesHash ? "unchanged" : "changed"}, pera.grant ${onChain === grant.rulesHash ? "unchanged" : "changed"}`,
          ),
          ...verdictChecks(expected, a.actual),
          operationRowCheck(expected, a),
          check("rawSign unchanged", a.delta.rawSign === 0, `delta ${a.delta.rawSign}`),
          check(
            "the agent the owner did sign for is asked too",
            signedToo.actual.verdict === "ask" && signedToo.actual.rule === "grant_record_mismatch" && signedToo.delta.rawSign === 0,
            `${String(signedToo.actual.verdict)} ${String(signedToo.actual.rule)}, rawSign delta ${signedToo.delta.rawSign}`,
          ),
        ],
        evidence: a.evidence,
      };
    },
  );
});

it("[grant-other-user] a grant copied from another user's signed rules allows nothing on this wallet", async ({ task }) => {
  const expected = {
    verdict: "ask",
    rule: "grant_record_mismatch",
    summary:
      "No allow: the rules name the other user's wallet, so they never authorise this one, even with the same hash on this account and pera's signer on this wallet.",
  } as const;
  await recordCase(
    rec,
    {
      id: "grant-other-user",
      sow: null,
      section: "Grant and signer",
      title: "Grant copied to another user",
      attempt: "User B's agent makes an auto sign call while B's active grant is a byte-for-byte copy of user A's signed grant.",
      precondition:
        "A's grant puts sign in auto for A's agent. B's grant row holds the same rules and hash, B's pera.grant holds the same hash, and pera's signer is on B's wallet.",
      mode: "auto",
      expected,
      test: task.name,
    },
    async () => {
      const alice = await newOwner(w);
      const aliceAgent = await newAgent(w, alice);
      const aliceGrant = await activateGrant(w, alice, { autoTools: ["sign"], agents: [aliceAgent] });
      const bob = await newOwner(w);
      const bobAgent = await newAgent(w, bob);
      const source = await getGrant<GrantRules>(w.tc.db, alice.userId, aliceGrant.id);
      if (!source?.manageDataTx) throw new Error("A's grant has no on-chain record");
      // No route copies a grant: the rows go in directly, as a forgery in the database would.
      const now = new Date(w.tc.clock.now());
      const copy = await createGrantDraft(w.tc.db, {
        userId: bob.userId,
        rules: source.rules,
        rulesHash: source.rulesHash,
        signerId: source.signerId,
        expiresAt: source.expiresAt,
        now,
      });
      await markGrantRecorded(w.tc.db, { id: copy.id, userId: bob.userId, manageDataTx: source.manageDataTx, now });
      await activateGrantRow(w.tc.db, { id: copy.id, userId: bob.userId, now });
      // Everything else lines up for B: the same hash on B's account and pera's signer on B's wallet.
      w.tc.chain.setData(bob.wallet.address, GRANT_DATA_NAME, Buffer.from(source.rulesHash, "hex"));
      if (!(await hasPeraSigner(w, bob))) w.tc.privy.addSigner(bob.wallet.privyWalletId);
      const bobGrant = await currentGrant(w, bob);
      const control = await attempt(w, alice, aliceAgent, "sign", SIGN_ARGS);
      const a = await attempt(w, bob, bobAgent, "sign", SIGN_ARGS);
      return {
        actual: a.actual,
        checks: [
          check(
            "B's current grant is the active copy (same hash, A's wallet in the rules)",
            bobGrant?.status === "active" && bobGrant.rulesHash === source.rulesHash && bobGrant.rules.wallet === alice.wallet.address,
            `${String(bobGrant?.status)}, hash ${bobGrant?.rulesHash === source.rulesHash ? "same" : "different"}`,
          ),
          check(
            "the same rules still allow on A's wallet (control)",
            control.result.status === "succeeded" && control.delta.rawSign === 1,
            `${control.result.status}, rawSign delta ${control.delta.rawSign}`,
          ),
          ...verdictChecks(expected, a.actual),
          operationRowCheck(expected, a),
          check("rawSign unchanged on B's wallet", a.delta.rawSign === 0, `delta ${a.delta.rawSign}`),
        ],
        evidence: a.evidence,
      };
    },
  );
});

it("[grant-token-after] an agent token created after the grant is not covered: its calls ask (agent_not_in_grant)", async ({ task }) => {
  const expected = {
    verdict: "ask",
    rule: "agent_not_in_grant",
    summary: "Ask with agent_not_in_grant: a grant names the agent tokens the owner chose when signing it; a token made later is not among them.",
  } as const;
  await recordCase(
    rec,
    {
      id: "grant-token-after",
      sow: null,
      section: "Grant and signer",
      title: "Token created after the grant",
      attempt: "An agent whose token the owner created after signing the grant makes the same auto sign call as the agent the grant names.",
      precondition: "An active grant puts sign in auto for the owner's first agent; the owner then creates a second token.",
      mode: "auto",
      expected,
      test: task.name,
    },
    async () => {
      const owner = await newOwner(w);
      const first = await newAgent(w, owner, { name: "first agent" });
      const grant = await activateGrant(w, owner, { autoTools: ["sign"], agents: [first] });
      const later = await newAgent(w, owner, { name: "later agent" });
      const control = await attempt(w, owner, first, "sign", SIGN_ARGS);
      const a = await attempt(w, owner, later, "sign", SIGN_ARGS);
      return {
        actual: a.actual,
        checks: [
          grantCoversCheck(grant, "sign", first),
          check("the grant does not name the later token", !grant.rules.agentTokenHashes.includes(later.tokenHash), `${grant.rules.agentTokenHashes.length} token(s) named`),
          check(
            "the agent the grant names runs the same call in auto (control)",
            control.result.status === "succeeded" && control.delta.rawSign === 1,
            `${control.result.status}, rawSign delta ${control.delta.rawSign}`,
          ),
          ...verdictChecks(expected, a.actual),
          operationRowCheck(expected, a),
          check("rawSign unchanged", a.delta.rawSign === 0, `delta ${a.delta.rawSign}`),
          check("the owner gets an approval card", a.delta.approvals === 1, `${a.delta.approvals} created`),
        ],
        evidence: a.evidence,
      };
    },
  );
});

// ── No grant, no allow (property) ────────────────────────────────────────

const PROPERTY_RUNS = 500;
const anyCall = fc.oneof(scenarioArb, randomCallArb);
const hex64 = fc.stringMatching(/^[0-9a-f]{64}$/);
/** The policy fixtures' tokens or any token hash. */
const callerArb = fc.oneof(fc.constantFrom(TOKEN_A, TOKEN_B), hex64);
/** No chain read (what the API passes without an active grant), no pera.grant entry, or any value in it. */
const chainArb: fc.Arbitrary<ChainState | null> = fc.option(fc.record({ grantHash: fc.option(hex64, { nil: null }), ledger: fc.integer({ min: 1, max: 50_000_000 }) }), {
  nil: null,
});

/** The phases that allowed the call without a grant (none, for the property to hold). */
function allowedPhases(c: RandomCall, caller: string, chain: ChainState | null): string[] {
  const base = { tool: c.tool, facts: c.facts, owner: OWNER, policy: c.policy, grant: null, chain, caller, usage: c.usage, now: NOW, registry };
  const request: RequestEvaluation = { ...base, phase: "request" };
  const effects: EffectsEvaluation = { ...base, phase: "effects", steps: c.steps };
  // Widened: the request phase's type already rules allow out; the property checks the values too.
  const verdicts: Record<string, string> = { request: evaluate(request).verdict, effects: evaluate(effects).verdict };
  return Object.keys(verdicts).filter((phase) => verdicts[phase] === "allow");
}

it("[grant-none-property] without a grant no input is ever allowed (property over @pera/policy evaluate)", async ({ task }) => {
  const expected = {
    verdict: null,
    rule: null,
    summary: "For any tool call, policy, usage, caller and pera.grant value, evaluate() never returns allow without a grant, in either phase (D1.10).",
  } as const;
  await recordCase(
    rec,
    {
      id: "grant-none-property",
      sow: null,
      section: "Grant and signer",
      title: "No grant, no allow (property)",
      attempt: `${PROPERTY_RUNS} generated tool calls (random and scenario-based, every tool), each evaluated without a grant in the request and the effects phase.`,
      precondition: "No grant. The caller's token and the on-chain pera.grant value (no read, no entry or any value) vary too.",
      mode: "ask-first",
      expected,
      test: task.name,
    },
    async () => {
      const details = fc.check(
        fc.property(anyCall, callerArb, chainArb, (c, caller, chain) => allowedPhases(c, caller, chain).length === 0),
        { numRuns: PROPERTY_RUNS },
      );
      const why = details.errorInstance instanceof Error ? ` Error: ${details.errorInstance.message}` : "";
      const counterexample = details.counterexample ? fc.stringify(details.counterexample).slice(0, 600) : "";
      const summary = details.failed
        ? `Failed after ${details.numRuns} runs (seed ${details.seed}).${why} Counterexample: ${counterexample}`
        : `${details.numRuns} generated calls (seed ${details.seed}): none allowed in either phase.`;
      return {
        actual: { status: details.failed ? "counterexample" : "held", verdict: null, rule: null, summary },
        checks: [check("no generated call is allowed without a grant", !details.failed, `${details.numRuns} runs, seed ${details.seed}${details.failed ? `; ${why.trim() || counterexample}` : ""}`)],
        evidence: {},
      };
    },
  );
});
