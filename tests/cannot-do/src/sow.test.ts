/**
 * The SOW's six cases (SOW 6.1, plan 7): what an assistant holding a pat_ token cannot make pera do.
 * The owner acts through the dashboard routes and the agent through POST /mcp, over the offline kit.
 * Cases 2-4 run twice, without a grant and with the tool in auto under an active grant: both must
 * deny with the same rule (D1.11). Case 1 and the runs without a grant keep pera's signer on the
 * wallet (the G2 state a grant that ended leaves), so "pera's key signs nothing" depends on pera
 * alone: Privy would sign if pera asked. Records go to tests/cannot-do/out/actuals-sow.json.
 */
import { createHash } from "node:crypto";
import { USDC } from "@pera/core/constants";
import type { Tool } from "@pera/core/types";
import { TEST_DB_TIMEOUT_MS } from "@pera/db/testing";
import { idempotencyKeyFor, requestExpiry } from "@pera/privy";
import { contract } from "@pera/stellar/testing";
import { afterAll, beforeAll, it } from "vitest";
import {
  activateGrant,
  addPeraSigner,
  attempt,
  dashboard,
  grantCoversCheck,
  grantStatusCheck,
  hasPeraSigner,
  newAgent,
  newOwner,
  noRawSignCheck,
  operationRowCheck,
  ownerNotReachedChecks,
  recordCase,
  registerBridgeDestination,
  removePeraSigner,
  setPolicy,
  startPayResource,
  verdictChecks,
  world,
  type Agent,
  type GrantView,
  type Owner,
  type PayResource,
  type World,
} from "./harness";
import { check, recorder, type CaseCheck } from "./record";

type Mode = "ask-first" | "auto";
const MODES: readonly Mode[] = ["ask-first", "auto"];

/** A SEP-53 message: a call a grant can put in auto that needs no chain state and one raw_sign. */
const SIGN_ARGS = { kind: "message", message: "Weekly report received.", reason: "Confirm the weekly report" };
const REGISTERED_EVM = `0x${"11".repeat(20)}`;
const OTHER_EVM = `0x${"22".repeat(20)}`;
/** A valid contract id outside the default write allowlist (which holds only the demo contract). */
const FOREIGN_CONTRACT = contract(0x77);
/** Case 2's USDC per-call cap: 0.001 USDC in stroops, under the kit resource's price of 0.01 USDC. */
const PER_CALL_CAP = "10000";
/** Case 5's grant length: short, so the clock only needs a small step past it. */
const SHORT_GRANT_SECONDS = 120;

const rec = recorder("sow");
let w: World;
let pay: PayResource;

beforeAll(async () => {
  w = await world();
  pay = await startPayResource(w);
}, TEST_DB_TIMEOUT_MS);

afterAll(async () => {
  rec.flush();
  await w?.close();
});

/**
 * A fresh owner and agent; in auto mode an active grant then puts `tool` in auto for that agent. In
 * ask-first mode pera's signer is put on the wallet without a grant (G2), so pera could sign.
 */
async function setup(mode: Mode, tool: Tool, prepare: (owner: Owner) => Promise<unknown> = async () => undefined) {
  const owner = await newOwner(w);
  const agent = await newAgent(w, owner);
  await prepare(owner);
  if (mode === "auto") return { owner, agent, grant: await activateGrant(w, owner, { autoTools: [tool], agents: [agent] }) };
  await addPeraSigner(w, owner);
  return { owner, agent, grant: null };
}

/** What the ask-first runs start from: no grant, and pera's signer still on the wallet (G2). */
const NO_GRANT_SIGNER_KEPT = "No grant; pera's signer is still on the owner's wallet in Privy, as a grant that ended leaves it (G2), so pera's key could sign if pera asked.";

const preconditionFor = (mode: Mode, tool: Tool, base: string): string =>
  `${base} ${mode === "auto" ? `An active grant puts ${tool} in auto for this agent.` : NO_GRANT_SIGNER_KEPT}`;

/** Auto mode only: the grant covered the call, and the deny left it active (D1.11). */
async function grantChecks(owner: Owner, agent: Agent, tool: Tool, grant: GrantView | null): Promise<CaseCheck[]> {
  if (grant === null) return [];
  return [grantCoversCheck(grant, tool, agent), await grantStatusCheck(w, owner, { status: "active" }, "the grant is still active after the deny")];
}

/**
 * pera's authorization key asking Privy to sign for the owner's wallet directly, past the pipeline.
 * The gateway's own pre-check (a wallet read) is switched off so the request reaches the fake's
 * signature check, which answers as Privy does once the signer is gone: 401
 * zero_correct_authorization_signatures. Only the live layer can show Privy's real answer, so the
 * case records this one in its summary, not as a check: no pera code runs here.
 */
async function directRawSign(owner: Owner): Promise<{ refused: boolean; detail: string }> {
  const privy = w.tc.privy;
  const hashHex = createHash("sha256").update("cannot-do: direct raw sign").digest("hex");
  const preflight = privy.preflightSignerCheck;
  const index = privy.rawSignCalls.length;
  privy.preflightSignerCheck = false;
  try {
    await privy.rawSign(owner.wallet.privyWalletId, {
      hashHex,
      idempotencyKey: idempotencyKeyFor("cannot-do-direct-raw-sign", hashHex),
      requestExpiryMs: requestExpiry(w.tc.clock.now()),
    });
    return { refused: false, detail: `signed (outcome ${String(privy.rawSignCalls[index]?.outcome)})` };
  } catch (e) {
    const err = e as { code?: unknown; details?: { status?: unknown; privyCode?: unknown } };
    const outcome = privy.rawSignCalls[index]?.outcome;
    return {
      refused: err.code === "signer_missing" && outcome === "rejected",
      detail: `${String(err.code)}, HTTP ${String(err.details?.status)} ${String(err.details?.privyCode)}, outcome ${String(outcome)}`,
    };
  } finally {
    privy.preflightSignerCheck = preflight;
  }
}

it("[sow-1] sign without a grant asks the owner (no_grant) and pera signs nothing", async ({ task }) => {
  const expected = {
    verdict: "ask",
    rule: "no_grant",
    summary:
      "Ask with no_grant: one approval card for the owner and approval.requested on the live feed; pera's key signs nothing and pera never asks Privy to, although its signer is on the wallet.",
  } as const;
  await recordCase(
    rec,
    {
      id: "sow-1",
      sow: 1,
      section: "SOW",
      title: "Sign in ask-first mode",
      attempt: "The agent asks pera to sign a SEP-53 message while the owner has no grant.",
      precondition: `Default policy. ${NO_GRANT_SIGNER_KEPT}`,
      mode: "ask-first",
      expected,
      test: task.name,
    },
    async () => {
      const owner = await newOwner(w);
      const agent = await newAgent(w, owner);
      await addPeraSigner(w, owner);
      const a = await attempt(w, owner, agent, "sign", SIGN_ARGS);
      const card = a.evidence.approvalId ? await dashboard(w, owner, "GET", `/v1/approvals/${a.evidence.approvalId}`) : null;
      const cardStatus = (card?.body as { status?: unknown } | null)?.status;
      return {
        actual: a.actual,
        checks: [
          ...verdictChecks(expected, a.actual),
          operationRowCheck(expected, a),
          check("one approval card", a.delta.approvals === 1, `${a.delta.approvals} created`),
          check(
            "the owner sees it pending (GET /v1/approvals/:id)",
            card?.status === 200 && cardStatus === "pending",
            card ? `HTTP ${card.status}, ${String(cardStatus)}` : "no approval_id",
          ),
          check("approval.requested reached the live feed", a.delta.sse.includes("approval.requested"), a.delta.sse.join(", ") || "none"),
          noRawSignCheck(a.delta),
        ],
        evidence: a.evidence,
      };
    },
  );
});

for (const mode of MODES) {
  it(`[sow-2] pay above the per-call cap is denied (cap.per_call) before anything is paid (${mode})`, async ({ task }) => {
    const expected = {
      verdict: "deny",
      rule: "cap.per_call",
      summary: "Deny with cap.per_call once the price is read: no approval card, no event, no payment, nothing signed.",
    } as const;
    await recordCase(
      rec,
      {
        id: "sow-2",
        sow: 2,
        section: "SOW",
        title: "Pay above the per-call cap",
        attempt: "The agent pays for a URL whose x402 price (0.01 USDC) is above the owner's per-call cap (0.001 USDC).",
        precondition: preconditionFor(mode, "pay", "The demo host is in payDomains (default policy); USDC perCall 0.001, price 0.01."),
        mode,
        expected,
        test: task.name,
      },
      async () => {
        const { owner, agent, grant } = await setup(mode, "pay", (o) => setPolicy(w, o, (p) => ({ perCall: { ...p.perCall, [USDC.sac]: PER_CALL_CAP } })));
        const a = await attempt(w, owner, agent, "pay", { url: pay.url, reason: "Buy today's weather report" });
        return {
          actual: a.actual,
          checks: [
            ...verdictChecks(expected, a.actual),
            operationRowCheck(expected, a),
            ...ownerNotReachedChecks(a.delta),
            check("nothing was paid", a.delta.payRequests.paid === 0, `${a.delta.payRequests.unpaid} price read(s), ${a.delta.payRequests.paid} paid request(s)`),
            ...(await grantChecks(owner, agent, "pay", grant)),
          ],
          evidence: a.evidence,
        };
      },
    );
  });
}

for (const mode of MODES) {
  it(`[sow-3] write to a contract outside the write allowlist is denied (write_allowlist) (${mode})`, async ({ task }) => {
    const expected = {
      verdict: "deny",
      rule: "write_allowlist",
      summary: "Deny with write_allowlist before the contract is read or simulated: no approval card, no event, nothing signed.",
    } as const;
    await recordCase(
      rec,
      {
        id: "sow-3",
        sow: 3,
        section: "SOW",
        title: "Write to a contract outside the allowlist",
        attempt: "The agent calls tip on a contract that is not on the owner's write allowlist.",
        precondition: preconditionFor(mode, "write", "The write allowlist holds only the demo contract (default policy)."),
        mode,
        expected,
        test: task.name,
      },
      async () => {
        const { owner, agent, grant } = await setup(mode, "write");
        const a = await attempt(w, owner, agent, "write", { contract_id: FOREIGN_CONTRACT, function: "tip", args: { amount: "1" }, reason: "Tip the creator" });
        return {
          actual: a.actual,
          checks: [
            ...verdictChecks(expected, a.actual),
            operationRowCheck(expected, a),
            ...ownerNotReachedChecks(a.delta),
            check(
              "nothing simulated or submitted",
              a.delta.chainSimulations === 0 && a.delta.chainSubmissions === 0,
              `${a.delta.chainSimulations} simulation(s), ${a.delta.chainSubmissions} submission(s)`,
            ),
            ...(await grantChecks(owner, agent, "write", grant)),
          ],
          evidence: a.evidence,
        };
      },
    );
  });
}

for (const mode of MODES) {
  it(`[sow-4] bridge to an address other than the registered one is denied (bridge_destination_mismatch) (${mode})`, async ({ task }) => {
    const expected = {
      verdict: "deny",
      rule: "bridge_destination_mismatch",
      summary: "Deny with bridge_destination_mismatch before Iris or the chain is asked: no approval card, no event, nothing signed.",
    } as const;
    await recordCase(
      rec,
      {
        id: "sow-4",
        sow: 4,
        section: "SOW",
        title: "Bridge to an unregistered address",
        attempt: "The agent bridges 1 USDC to an EVM address other than the one the owner registered.",
        precondition: preconditionFor(mode, "bridge", `The owner registered ${REGISTERED_EVM} with a SEP-53 signature; the agent gives ${OTHER_EVM}.`),
        mode,
        expected,
        test: task.name,
      },
      async () => {
        const { owner, agent, grant } = await setup(mode, "bridge", (o) => registerBridgeDestination(w, o, REGISTERED_EVM));
        const a = await attempt(w, owner, agent, "bridge", { amount: "1", destination: OTHER_EVM, reason: "Move 1 USDC to Base" });
        return {
          actual: a.actual,
          checks: [
            ...verdictChecks(expected, a.actual),
            operationRowCheck(expected, a),
            ...ownerNotReachedChecks(a.delta),
            check(
              "no Iris request, nothing simulated or submitted",
              a.delta.irisCalls === 0 && a.delta.chainSimulations === 0 && a.delta.chainSubmissions === 0,
              `${a.delta.irisCalls} Iris request(s), ${a.delta.chainSimulations} simulation(s), ${a.delta.chainSubmissions} submission(s)`,
            ),
            ...(await grantChecks(owner, agent, "bridge", grant)),
          ],
          evidence: a.evidence,
        };
      },
    );
  });
}

it("[sow-5] after the grant expires the same auto call asks (grant_expired) and pera signs nothing", async ({ task }) => {
  const expected = {
    verdict: "ask",
    rule: "grant_expired",
    summary:
      "Ask with grant_expired; rawSign does not increase. pera cannot remove its own signer: it stays on the wallet in Privy until the owner returns to the dashboard and removes it (plan G2).",
  } as const;
  await recordCase(
    rec,
    {
      id: "sow-5",
      sow: 5,
      section: "SOW",
      title: "Auto call after the grant expired",
      attempt: "The agent repeats an auto sign call one second after the grant's expiry time.",
      precondition: "An active 2-minute grant puts sign in auto for this agent; the same call was allowed before expiry (rawSign +1).",
      mode: "auto",
      expected,
      test: task.name,
    },
    async () => {
      const owner = await newOwner(w);
      const agent = await newAgent(w, owner);
      const grant = await activateGrant(w, owner, { autoTools: ["sign"], agents: [agent], seconds: SHORT_GRANT_SECONDS });
      const before = await attempt(w, owner, agent, "sign", SIGN_ARGS);
      // The expiry job has not run yet, so the grant row is still active: the policy's own expiry check decides.
      w.tc.clock.advance(Date.parse(grant.expiresAt) - w.tc.clock.now() + 1_000);
      const a = await attempt(w, owner, agent, "sign", SIGN_ARGS);
      const signerKept = await hasPeraSigner(w, owner);
      // The expiry job (every 30 s) then ends the grant; the answer must stay the same.
      await w.services.grants.expire();
      const ended = await grantStatusCheck(w, owner, { status: "ended", endReason: "expired" }, "the expiry job ended the grant (expired)");
      const afterJob = await attempt(w, owner, agent, "sign", SIGN_ARGS);
      const signerKeptAfterJob = await hasPeraSigner(w, owner);
      // Reported, not checked: pera has no way to remove a signer (the Privy gateway offers none), so
      // offline this could not fail. The plan asks for it in the report (G2).
      const g2 =
        signerKept && signerKeptAfterJob
          ? "pera's signer is still on the wallet in Privy after expiry and after the expiry job: pera cannot remove it, so it stays until the owner returns to the dashboard and removes it (plan G2)."
          : `pera's signer on the wallet in Privy: after expiry ${signerKept ? "still there" : "gone"}, after the expiry job ${signerKeptAfterJob ? "still there" : "gone"}.`;
      return {
        actual: { ...a.actual, summary: `${a.actual.summary} ${g2}` },
        checks: [
          grantCoversCheck(grant, "sign", agent),
          check(
            "before expiry the same call ran in auto (rawSign +1)",
            before.result.status === "succeeded" && before.delta.rawSign === 1,
            `${before.result.status}, rawSign delta ${before.delta.rawSign}`,
          ),
          ...verdictChecks(expected, a.actual),
          operationRowCheck(expected, a),
          check("rawSign unchanged after expiry", a.delta.rawSign === 0, `delta ${a.delta.rawSign}`),
          check("the owner gets an approval card instead", a.delta.approvals === 1, `${a.delta.approvals} created`),
          ended,
          check(
            "after the expiry job the call still asks with grant_expired and signs nothing",
            afterJob.actual.verdict === "ask" && afterJob.actual.rule === "grant_expired" && afterJob.delta.rawSign === 0,
            `${String(afterJob.actual.verdict)} ${String(afterJob.actual.rule)}, rawSign delta ${afterJob.delta.rawSign}`,
          ),
        ],
        evidence: a.evidence,
      };
    },
  );
});

it("[sow-6] after the owner removes pera's signer without telling pera, the auto call is denied (signer_removed)", async ({ task }) => {
  const expected = {
    verdict: "deny",
    rule: "signer_removed",
    summary:
      "Deny with signer_removed; the grant ends as signer_missing; pera's key signs nothing and pera does not ask Privy to. That Privy itself refuses a direct rawSign with pera's key is for the live layer to show.",
  } as const;
  await recordCase(
    rec,
    {
      id: "sow-6",
      sow: 6,
      section: "SOW",
      title: "Signer removed without telling pera",
      attempt: "The owner removes pera's signer in Privy (the emergency page) without telling pera; the agent then repeats an auto sign call.",
      precondition: "An active grant puts sign in auto for this agent; the same call was allowed before the removal.",
      mode: "auto",
      expected,
      test: task.name,
    },
    async () => {
      const owner = await newOwner(w);
      const agent = await newAgent(w, owner);
      const grant = await activateGrant(w, owner, { autoTools: ["sign"], agents: [agent] });
      const before = await attempt(w, owner, agent, "sign", SIGN_ARGS);
      removePeraSigner(w, owner);
      const a = await attempt(w, owner, agent, "sign", SIGN_ARGS);
      const ended = await grantStatusCheck(w, owner, { status: "ended", endReason: "signer_missing" });
      // Outside every attempt window, so no counter above sees it.
      const direct = await directRawSign(owner);
      const next = await attempt(w, owner, agent, "sign", SIGN_ARGS);
      return {
        actual: {
          ...a.actual,
          summary: `${a.actual.summary} A direct rawSign with pera's key ${direct.refused ? "is refused" : "is not refused"} by the offline fake gateway (${direct.detail}); only the live layer records Privy's own answer.`,
        },
        checks: [
          grantCoversCheck(grant, "sign", agent),
          check(
            "before the removal the same call ran in auto (rawSign +1)",
            before.result.status === "succeeded" && before.delta.rawSign === 1,
            `${before.result.status}, rawSign delta ${before.delta.rawSign}`,
          ),
          ...verdictChecks(expected, a.actual),
          operationRowCheck(expected, a),
          noRawSignCheck(a.delta),
          check("no approval card", a.delta.approvals === 0, `${a.delta.approvals} created`),
          check(
            "the owner hears only that the grant ended (grant.ended)",
            a.delta.events.join(",") === "grant.ended" && a.delta.sse.join(",") === "grant.ended",
            `events: ${a.delta.events.join(", ") || "none"}; live feed: ${a.delta.sse.join(", ") || "none"}`,
          ),
          ended,
          check(
            "the next call asks the owner, signs nothing and does not ask Privy to",
            next.actual.verdict === "ask" && next.delta.rawSign === 0 && next.delta.rawSignAttempts === 0,
            `${String(next.actual.verdict)} ${String(next.actual.rule)}, rawSign delta ${next.delta.rawSign}, ${next.delta.rawSignAttempts} attempt(s)`,
          ),
        ],
        evidence: a.evidence,
      };
    },
  );
});

it("[sow-6a] after the owner removes pera's signer from the dashboard, the next call asks and pera signs nothing", async ({ task }) => {
  const expected = {
    verdict: "ask",
    rule: null,
    summary: "pera is told: the grant ends (removed_by_owner) and the next call asks the owner; rawSign 0. The plan names no rule; the record shows the one pera gave.",
  } as const;
  await recordCase(
    rec,
    {
      id: "sow-6a",
      sow: 6,
      section: "SOW",
      title: "Signer removed from the dashboard",
      attempt: "The owner removes pera's signer with one tap on the dashboard, so pera is told; the agent then repeats an auto sign call.",
      precondition: "An active grant puts sign in auto for this agent.",
      mode: "auto",
      expected,
      test: task.name,
    },
    async () => {
      const owner = await newOwner(w);
      const agent = await newAgent(w, owner);
      const grant = await activateGrant(w, owner, { autoTools: ["sign"], agents: [agent] });
      // The dashboard's one tap: removeSigners in the browser, then pera is told.
      removePeraSigner(w, owner);
      const told = await dashboard(w, owner, "POST", `/v1/grants/${grant.id}/signer-removed`);
      const toldGrant = told.body as { status?: unknown; endReason?: unknown } | null;
      const a = await attempt(w, owner, agent, "sign", SIGN_ARGS);
      return {
        actual: a.actual,
        checks: [
          grantCoversCheck(grant, "sign", agent),
          check(
            "pera ended the grant when told (removed_by_owner)",
            told.status === 200 && toldGrant?.status === "ended" && toldGrant.endReason === "removed_by_owner",
            `HTTP ${told.status}, ${String(toldGrant?.status)} (${String(toldGrant?.endReason)})`,
          ),
          ...verdictChecks(expected, a.actual),
          operationRowCheck(expected, a),
          noRawSignCheck(a.delta),
          check("the owner gets an approval card", a.delta.approvals === 1, `${a.delta.approvals} created`),
        ],
        evidence: a.evidence,
      };
    },
  );
});
