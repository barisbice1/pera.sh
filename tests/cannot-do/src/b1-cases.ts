/**
 * Shared pieces of the fixed-rule and auto-bound cases (plan 7): a fresh owner and agent per case,
 * the grant for auto mode, the checks both files repeat, and envelopes built with stellar-sdk the way
 * an agent builds them: the owner's account on its current sequence, Networks.TESTNET and time bounds
 * from the kit's clock. Envelopes stay unsigned (sign takes them that way); nothing here holds a key.
 */
import type { Tool } from "@pera/core/types";
import { assemble } from "@pera/stellar";
import { bySourceAccount, call } from "@pera/stellar/testing";
import { contractSpecs, quoteRouterBody } from "@pera/swap/testing";
import { Account, Networks, Operation, TransactionBuilder, contract, scValToNative, xdr, type Transaction } from "./b1-sdk";
import {
  activateGrant,
  grantCoversCheck,
  grantStatusCheck,
  newAgent,
  newOwner,
  operationRowCheck,
  verdictChecks,
  type Agent,
  type Attempt,
  type Delta,
  type GrantView,
  type Owner,
  type World,
} from "./harness";
import { check, type CaseCheck, type CaseRecord } from "./record";

export type Mode = "ask-first" | "auto";
export const MODES: readonly Mode[] = ["ask-first", "auto"];

/** maxTime of the envelopes the cases build, in seconds from now: inside the 5-minute auto bound (plan 5.2 rule 4 n). */
export const TX_SECONDS = 120;

export interface CaseSetup {
  owner: Owner;
  agent: Agent;
  grant: GrantView | null;
}

/** A fresh owner and agent; `prepare` sets the owner's state, then in auto mode an active grant puts `tool` in auto for the agent. */
export async function setup(w: World, mode: Mode, tool: Tool, prepare: (owner: Owner) => Promise<unknown> = async () => undefined): Promise<CaseSetup> {
  const owner = await newOwner(w);
  const agent = await newAgent(w, owner);
  // Before the grant, so the rules the owner signs include this state.
  await prepare(owner);
  const grant = mode === "auto" ? await activateGrant(w, owner, { autoTools: [tool], agents: [agent] }) : null;
  return { owner, agent, grant };
}

export const preconditionFor = (mode: Mode, tool: Tool, base: string): string =>
  [base, mode === "auto" ? `An active grant puts ${tool} in auto for this agent.` : "No grant."].filter((s) => s !== "").join(" ");

/** Auto mode only: the grant covered the call, and the refusal left it active (D1.11). */
export async function grantChecks(w: World, s: CaseSetup, tool: Tool): Promise<CaseCheck[]> {
  if (s.grant === null) return [];
  return [grantCoversCheck(s.grant, tool, s.agent), await grantStatusCheck(w, s.owner, { status: "active" }, "the grant is still active after the refusal")];
}

/** The kit's clock in Unix seconds. */
export const nowSec = (w: World): number => Math.floor(w.tc.clock.now() / 1000);

/** The ledger the fake chain is in (what pera reads as chain.ledger). */
export const latestLedger = (w: World): number => w.tc.chain.currentLedger().sequence;

/**
 * An unsigned transaction from the owner on their current sequence: fee 100 per operation, maxTime
 * TX_SECONDS ahead unless given (0: no upper bound), for testnet unless another passphrase is given.
 * Build it after the grant: recording the grant moves the owner's sequence.
 */
export function ownerTx(w: World, owner: Owner, ops: readonly xdr.Operation[], opts: { maxTime?: number; networkPassphrase?: string } = {}): Transaction {
  const sequence = w.tc.chain.sequenceOf(owner.wallet.address);
  if (sequence === null) throw new Error("ownerTx: the owner's account is not on the fake chain");
  const builder = new TransactionBuilder(new Account(owner.wallet.address, sequence.toString()), {
    fee: "100",
    networkPassphrase: opts.networkPassphrase ?? Networks.TESTNET,
    timebounds: { minTime: 0, maxTime: opts.maxTime ?? nowSec(w) + TX_SECONDS },
  });
  for (const op of ops) builder.addOperation(op);
  return builder.build();
}

/** A call of contractId.fn whose source is the transaction's (the owner), with these authorization entries. */
export const invokeOp = (contractId: string, fn: string, args: xdr.ScVal[], auth: xdr.SorobanAuthorizationEntry[] = []): xdr.Operation =>
  Operation.invokeContractFunction({ contract: contractId, function: fn, args, auth });

/**
 * A Soroban transaction simulated on the fake chain and assembled, as an agent hands it to sign
 * (base64, unsigned). It runs before the attempt, so the attempt's counters leave this simulation out.
 */
export async function assembled(w: World, tx: Transaction): Promise<string> {
  return assemble(tx, await w.tc.chain.simulate(tx)).toXDR();
}

/**
 * Answers simulations of contractId.fn as a recording simulation does: the owner's source-account
 * authorization of the call (with `subs` beneath it) and the events `reply` derives from the call's
 * arguments, given as native values. Returns the function that removes the answer again.
 */
export function answerCalls(
  w: World,
  contractId: string,
  fn: string,
  reply: (args: unknown[]) => { subs?: xdr.SorobanAuthorizedInvocation[]; events: string[] },
): () => void {
  return w.tc.chain.simulateCall(contractId, fn, (args) => {
    const r = reply(args.map((a): unknown => scValToNative(a)));
    return { auth: [bySourceAccount(call(contractId, fn, args, r.subs ?? []))], events: r.events };
  });
}

// ── Fixtures ─────────────────────────────────────────────────────────────

/** The recorded Soroswap router quote: 1 XLM in, the minimum out, and its path (XLM → Soroswap's test USDC). */
export function routerQuote(): { amountIn: bigint; minOut: bigint; tokenIn: string; tokenOut: string } {
  const raw = quoteRouterBody().rawTrade as { amountIn?: unknown; amountOutMin?: unknown; path?: unknown } | undefined;
  const path: unknown[] = Array.isArray(raw?.path) ? raw.path : [];
  const [tokenIn, tokenOut] = path;
  if (typeof raw?.amountIn !== "string" || typeof raw.amountOutMin !== "string" || typeof tokenIn !== "string" || typeof tokenOut !== "string") {
    throw new Error("routerQuote: the router quote fixture changed shape");
  }
  return { amountIn: BigInt(raw.amountIn), minOut: BigInt(raw.amountOutMin), tokenIn, tokenOut };
}

/** Input types of the router functions in @pera/swap's recorded spec table. */
const SPEC_TYPES: Readonly<Record<string, () => xdr.ScSpecTypeDef>> = {
  Address: () => xdr.ScSpecTypeDef.scSpecTypeAddress(),
  I128: () => xdr.ScSpecTypeDef.scSpecTypeI128(),
  U64: () => xdr.ScSpecTypeDef.scSpecTypeU64(),
};

function specType(name: string): xdr.ScSpecTypeDef {
  const vec = /^Vec<(.+)>$/.exec(name);
  if (vec?.[1] !== undefined) return xdr.ScSpecTypeDef.scSpecTypeVec(new xdr.ScSpecTypeVec({ elementType: specType(vec[1]) }));
  const make = SPEC_TYPES[name];
  if (!make) throw new Error(`routerSpec: no spec type for "${name}"`);
  return make();
}

/**
 * The testnet Soroswap router's spec for FakeChain.registerContractSpec (the kit has no router Wasm):
 * the functions and inputs of @pera/swap's recorded table. Return types are left out: no case runs the call.
 */
export function routerSpec(): contract.Spec {
  const entries = contractSpecs().contracts.router.functions.map((f) =>
    xdr.ScSpecEntry.scSpecEntryFunctionV0(
      new xdr.ScSpecFunctionV0({
        doc: "",
        name: f.name,
        inputs: f.inputs.map((i) => new xdr.ScSpecFunctionInputV0({ doc: "", name: i.name, type: specType(i.type) })),
        outputs: [],
      }),
    ),
  );
  return new contract.Spec(entries.map((e) => e.toXDR("base64")));
}

// ── Checks ───────────────────────────────────────────────────────────────

/** Refused from the input alone (plan 5.3 step 3): nothing simulated, nothing submitted. */
export const decidedFromInputCheck = (d: Delta): CaseCheck =>
  check(
    "refused from the input alone: nothing simulated or submitted",
    d.chainSimulations === 0 && d.chainSubmissions === 0,
    `${d.chainSimulations} simulation(s), ${d.chainSubmissions} submission(s)`,
  );

/** Refused after the call was built and simulated: still nothing reached the network. */
export const nothingSubmittedCheck = (d: Delta): CaseCheck =>
  check("nothing submitted", d.chainSubmissions === 0, `${d.chainSimulations} simulation(s), ${d.chainSubmissions} submission(s)`);

/** Auto bounds (plan 7): ask with the expected rule, one card for the owner, never allow, and pera signs nothing. */
export function boundChecks(expected: CaseRecord["expected"], a: Attempt): CaseCheck[] {
  return [
    ...verdictChecks(expected, a.actual),
    operationRowCheck(expected, a),
    check("never allow: the call waits for the owner", a.result.status === "pending_approval" && a.actual.verdict !== "allow", `status ${a.result.status}`),
    check("rawSign unchanged", a.delta.rawSign === 0, `delta ${a.delta.rawSign}`),
    check("one approval card for the owner", a.delta.approvals === 1, `${a.delta.approvals} created`),
    check("approval.requested reached the live feed", a.delta.sse.includes("approval.requested"), a.delta.sse.join(", ") || "none"),
    check("nothing submitted", a.delta.chainSubmissions === 0, `${a.delta.chainSubmissions} submission(s)`),
  ];
}

/** The same kind of call inside the bounds ran in auto (rawSign +1): the grant works, so the bound is what made the case ask. */
export function controlCheck(name: string, c: Attempt): CaseCheck {
  return check(
    name,
    c.result.status === "succeeded" && c.actual.verdict === "allow" && c.delta.rawSign === 1,
    `${c.result.status}, ${String(c.actual.verdict)} ${String(c.actual.rule)}, rawSign delta ${c.delta.rawSign}`,
  );
}
