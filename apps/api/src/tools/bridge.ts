/**
 * bridge (plan 5.4, D2.5): USDC from the owner's Stellar testnet wallet to the EVM address the owner
 * registered with SEP-53 (D1.8g), on Base Sepolia, over Circle CCTP V2. Two owner transactions on
 * one card: a USDC approve of exactly the burn amount to the TokenMessengerMinter that lapses after
 * ~120 ledgers, then deposit_for_burn to domain 6 with the registered address as mint recipient. The
 * recipient is fixed in the message Circle attests, so whoever relays the mint cannot redirect it.
 * The relayer (apps/relayer) mints on Base Sepolia; jobs/bridge.ts reports the mint.
 *
 * The tool never chooses an address: the destination is the registered one or the call is denied
 * (rule bridge_destination_mismatch / bridge_destination_missing, decided by @pera/policy).
 */
import { fromStroops, toStroops } from "@pera/core/amount";
import { CCTP, LEDGER_SECONDS, USDC } from "@pera/core/constants";
import { errorMessage, PeraError } from "@pera/core/errors";
import { baseAddressUrl, stellarContractUrl } from "@pera/core/explorer";
import {
  APPROVE_EXPIRATION_LEDGERS,
  approveCall,
  depositForBurnCall,
  evmAddressToBytes32Hex,
  irisMessagesUrl,
  minimumFeeBps,
  planBurn,
  readDepositForBurn,
  STANDARD_FINALITY_THRESHOLD,
  type DepositForBurn,
} from "@pera/cctp";
import { createApprovedOnlyTransfer, getBridgeTransfer, isUniqueViolation, markTransferBurned } from "@pera/db";
import type { DecodedEffects, JsonValue, RequestFacts } from "@pera/policy";
import { z } from "zod";
import type { AppContext } from "../context";
import { decimalAmount, inputBase } from "./common";
import { decodeTx, ownerSorobanCall, txStep, type OwnerSorobanCallResult } from "./steps";
import type { BuiltStep, CardItem, StepOutcome, ToolContext, ToolDefinition } from "./types";

const TMM = CCTP.tokenMessengerMinter;

export const bridgeInput = z.object({
  ...inputBase,
  amount: decimalAmount.describe('USDC to bridge, e.g. "1.5". CCTP carries 6 decimals: a 7th decimal stays in the wallet.'),
  destination: z
    .string()
    .trim()
    .regex(/^0x[0-9a-fA-F]{40}$/, { error: "destination: an EVM address, 0x followed by 40 hex characters" })
    .optional()
    .describe("Optional. The owner's registered EVM address on Base Sepolia; any other address is denied."),
});
export type BridgeInput = z.infer<typeof bridgeInput>;

const stroopString = z.string().regex(/^(0|[1-9]\d{0,38})$/);

/**
 * What resolve() decided, stored in operations.effects (OperationState.intent) and parsed again
 * before every build: after a restart it comes back from the database. Amounts are stroop strings.
 */
export const bridgeIntentSchema = z.object({
  /** Burned and approved (a multiple of 10 stroops). */
  amount: stroopString,
  /** What the assistant asked for, before rounding down to 6 decimals. */
  requested: stroopString,
  /** requested − amount: stays with the owner. */
  dust: stroopString,
  /** deposit_for_burn max_fee (a multiple of 10 stroops). */
  maxFee: stroopString,
  /** Iris minimum fee for finality 2000 when resolved (may be fractional). */
  minimumFeeBps: z.number().min(0).max(10_000),
  /** The registered EVM address left-padded to 32 bytes, lower-case 0x hex. */
  mintRecipient: z.string().regex(/^0x[0-9a-f]{64}$/),
  destinationDomain: z.literal(CCTP.baseSepoliaDomain),
  minFinality: z.literal(STANDARD_FINALITY_THRESHOLD),
  /** The registered EVM address, lower-case. */
  evmAddress: z.string().regex(/^0x[0-9a-f]{40}$/),
});
export type BridgeIntent = z.infer<typeof bridgeIntentSchema>;

export function parseBridgeIntent(raw: unknown): BridgeIntent {
  const parsed = bridgeIntentSchema.safeParse(raw);
  if (!parsed.success || evmAddressToBytes32Hex(parsed.data.evmAddress) !== parsed.data.mintRecipient) {
    throw new PeraError("bridge_intent_invalid", "the stored bridge intent is not valid; the bridge has to start again");
  }
  return parsed.data;
}

type BridgeFacts = Extract<RequestFacts, { tool: "bridge" }>;

/** Phase "request" facts: the amount before rounding (what the caps see) and the destination as given. */
function factsOf(input: BridgeInput): BridgeFacts {
  return { tool: "bridge", amount: toStroops(input.amount).toString(), destination: input.destination ? input.destination.toLowerCase() : null };
}

const usdc = (stroops: string | bigint): string => `${fromStroops(stroops)} USDC`;
const shortEvm = (address: string): string => `${address.slice(0, 6)}…${address.slice(-4)}`;

function staleAtOf(call: OwnerSorobanCallResult): number | null {
  const maxTime = Number(call.tx.timeBounds?.maxTime ?? "0");
  return maxTime > 0 ? maxTime * 1000 : null;
}

function asObject(v: JsonValue): { [key: string]: JsonValue } {
  return v !== null && typeof v === "object" && !Array.isArray(v) ? v : {};
}

/** The hash of the step's own transaction (kind "approve" or "burn"). */
function txHashOf(outcome: StepOutcome, kind: "approve" | "burn"): string {
  const hash = outcome.chainTxs.find((t) => t.kind === kind)?.hash;
  if (!hash) throw new PeraError("bridge_tx_missing", `the ${kind} outcome carries no ${kind} transaction`);
  return hash.toLowerCase();
}

/** Why a step cannot be signed, from the decoder's simulation note (first failure line, already capped). */
function unsignable(label: string, effects: DecodedEffects): string {
  const note = effects.notes.find((n) => n.startsWith("the simulation")) ?? "the simulation failed";
  return `The ${label} cannot be signed: ${note}.`;
}

/** A step whose simulation failed is never put in front of a signer: nothing would land. */
function notSignable(label: string, effects: DecodedEffects): StepOutcome {
  return { status: "failed", chainTxs: [], result: null, error: { code: "simulation_failed", message: unsignable(label, effects) } };
}

/** Best effort: the burn simulation reports a shortfall too, but only after the approve landed. */
async function usdcWarnings(ctx: ToolContext, amount: bigint): Promise<string[]> {
  try {
    const balances = await ctx.app.stellar.balances(ctx.owner.address);
    const line = balances.classic.find((c) => c.asset === USDC.sac);
    if (!line) return ["The wallet has no USDC trustline: the burn would fail."];
    const have = BigInt(line.amount);
    return have < amount ? [`The wallet holds ${usdc(have)}; this bridge burns ${usdc(amount)}.`] : [];
  } catch {
    return [];
  }
}

function commonItems(intent: BridgeIntent): CardItem[] {
  const rounded = intent.dust !== "0" ? ` (requested ${usdc(intent.requested)}; CCTP carries 6 decimals, so ${usdc(intent.dust)} stays in the wallet)` : "";
  return [
    { label: "Amount", value: `${usdc(intent.amount)}${rounded}` },
    { label: "Max fee", value: `${usdc(intent.maxFee)} (Circle's minimum fee: ${intent.minimumFeeBps} bps)` },
    { label: "Destination", value: intent.evmAddress, href: baseAddressUrl(intent.evmAddress) },
    { label: "Network", value: `Base Sepolia (CCTP domain ${intent.destinationDomain}), standard finality` },
  ];
}

const validUntil = (staleAt: number | null): CardItem[] => (staleAt === null ? [] : [{ label: "Valid until", value: new Date(staleAt).toISOString() }]);

/** Step 0: USDC approve(owner, TokenMessengerMinter, amount, latest + 120). */
async function buildApprove(intent: BridgeIntent, ctx: ToolContext): Promise<BuiltStep> {
  const amount = BigInt(intent.amount);
  const { sequence } = await ctx.app.stellar.latestLedger();
  const expirationLedger = sequence + APPROVE_EXPIRATION_LEDGERS;
  const call = await ownerSorobanCall(ctx, approveCall({ owner: ctx.owner.address, amount, expirationLedger }));
  const effects = decodeTx(ctx, call.xdr, call.simulation);
  const staleAt = staleAtOf(call);
  const minutes = Math.round((APPROVE_EXPIRATION_LEDGERS * LEDGER_SECONDS) / 60);
  const summary: CardItem[] = [
    ...commonItems(intent),
    { label: "Allowance", value: `${usdc(amount)} to the CCTP TokenMessengerMinter, lapses at ledger ${expirationLedger} (about ${minutes} minutes)`, href: stellarContractUrl(TMM) },
    { label: "Contract", value: `USDC ${USDC.sac} · approve`, href: stellarContractUrl(USDC.sac) },
    ...validUntil(staleAt),
  ];
  const warnings = [...(call.failed ? [unsignable("approve", effects)] : []), ...(await usdcWarnings(ctx, amount))];
  const step = txStep({ tctx: ctx, label: "approve", kind: "approve", xdr: call.xdr, hashHex: call.hashHex, effects, staleAt, summary, warnings });
  return {
    ...step,
    async execute(signer) {
      if (call.failed) return notSignable("approve", effects);
      const outcome = await step.execute(signer);
      return outcome.status === "succeeded" ? openTransfer(ctx, intent, outcome, expirationLedger) : outcome;
    },
  };
}

/**
 * Opens the bridge_transfers row right after the approve lands (plan 5.4). Without the row the
 * relayer would never mint, so a failed write fails the step and no burn follows; the allowance
 * lapses on its own.
 */
async function openTransfer(ctx: ToolContext, intent: BridgeIntent, outcome: StepOutcome, expirationLedger: number): Promise<StepOutcome> {
  const approveTx = txHashOf(outcome, "approve");
  const result: JsonValue = { ...asObject(outcome.result), allowance_expiration_ledger: expirationLedger };
  if (await openTransferRow(ctx.app, { userId: ctx.owner.userId, operationId: ctx.operationId }, intent.amount, approveTx)) return { ...outcome, result };
  return {
    ...outcome,
    status: "failed",
    result,
    error: { code: "bridge_record_failed", message: `The approve landed but pera could not record the transfer, so nothing was burned. The allowance lapses at ledger ${expirationLedger}.` },
  };
}

/** What the transfer-row helpers need from the app context. */
export type TransferRowApp = Pick<AppContext, "db" | "clock" | "log">;
/** One owner's bridge operation; another user's id behaves as not found. */
export interface TransferRowIds {
  userId: string;
  operationId: string;
}

/**
 * Opens the approved_only row of a landed approve. True when the operation has its row afterwards:
 * opened now, or already opened by this approve or by an earlier run of the step that is not burned
 * yet. False (logged) otherwise: the caller must not go on to a burn the relayer would never mint.
 */
export async function openTransferRow(app: TransferRowApp, ids: TransferRowIds, amount: string, approveTx: string): Promise<boolean> {
  try {
    await createApprovedOnlyTransfer(app.db, { ...ids, amount, approveTx, now: new Date(app.clock.now()) });
    return true;
  } catch (err) {
    const existing = isUniqueViolation(err) ? await getBridgeTransfer(app.db, ids.userId, ids.operationId) : null;
    if (existing && (existing.status === "approved_only" || existing.approveTx === approveTx)) return true;
    app.log.error({ ...ids, approveTx, err: errorMessage(err) }, "bridge: the approve landed but the transfer row could not be written");
    return false;
  }
}

/** The approve's allowance expiry, as step 0's outcome recorded it (null for an older outcome shape). */
function allowanceExpiry(approve: StepOutcome): number | null {
  const v = asObject(approve.result)["allowance_expiration_ledger"];
  return typeof v === "number" && Number.isSafeInteger(v) ? v : null;
}

/** The burn as the effects decoder read it from the transaction pera is about to have signed. */
function decodedBurn(effects: DecodedEffects, intent: BridgeIntent): DepositForBurn {
  const root = effects.calls.find((c) => c.root);
  const burn = root ? readDepositForBurn(root) : null;
  const matches =
    burn !== null &&
    burn.amount === BigInt(intent.amount) &&
    burn.maxFee === BigInt(intent.maxFee) &&
    burn.destinationDomain === intent.destinationDomain &&
    burn.mintRecipient === intent.mintRecipient &&
    burn.minFinalityThreshold === intent.minFinality;
  if (!matches) throw new PeraError("bridge_burn_mismatch", "the built burn does not match the bridge intent");
  return burn;
}

/** Step 1: TokenMessengerMinter deposit_for_burn to domain 6, spending the approve's allowance. */
async function buildBurn(intent: BridgeIntent, done: StepOutcome[], ctx: ToolContext): Promise<BuiltStep> {
  const approve = done[0];
  if (approve?.status !== "succeeded") throw new PeraError("bridge_approve_missing", "the burn is built only after the approve step succeeded");
  const call = await ownerSorobanCall(
    ctx,
    depositForBurnCall({
      owner: ctx.owner.address,
      amount: BigInt(intent.amount),
      mintRecipient: intent.evmAddress,
      maxFee: BigInt(intent.maxFee),
      minFinalityThreshold: intent.minFinality,
    }),
  );
  const effects = decodeTx(ctx, call.xdr, call.simulation);
  const burn = decodedBurn(effects, intent);
  const staleAt = staleAtOf(call);
  const summary: CardItem[] = [
    ...commonItems(intent),
    { label: "Contract", value: `CCTP TokenMessengerMinter ${TMM} · deposit_for_burn`, href: stellarContractUrl(TMM) },
    { label: "Mint", value: "pera's relayer mints on Base Sepolia once Circle attests the burn (about a minute)" },
    ...validUntil(staleAt),
  ];
  const warnings: string[] = [];
  if (call.failed) warnings.push(unsignable("burn", effects));
  const expiry = allowanceExpiry(approve);
  if (expiry !== null && call.latestLedger > expiry) warnings.push(`The USDC allowance from the approve lapsed at ledger ${expiry}: this bridge has to start again.`);
  const step = txStep({ tctx: ctx, label: "burn", kind: "burn", xdr: call.xdr, hashHex: call.hashHex, effects, staleAt, summary, warnings });
  return {
    ...step,
    async execute(signer) {
      if (call.failed) return notSignable("burn", effects);
      const outcome = await step.execute(signer);
      if (outcome.status !== "succeeded") return outcome;
      return afterBurn(ctx, intent, outcome, { mintRecipient: burn.mintRecipient, destDomain: burn.destinationDomain });
    },
  };
}

/** Where the burn sends the USDC, as recorded in bridge_transfers (mint_recipient bytes32, dest_domain). */
export interface BurnTarget {
  mintRecipient: string;
  destDomain: number;
}

/** bridge.burned for the owner's streams (amount in USDC, the registered EVM address). */
export function burnedEvent(operationId: string, intent: BridgeIntent, burnTx: string): NonNullable<StepOutcome["events"]>[number] {
  return { type: "bridge.burned", payload: { operationId, burnTx, amount: fromStroops(intent.amount), evmAddress: intent.evmAddress } };
}

/** What a landed burn adds: the row moves to burned, the result names the burn, bridge.burned goes out. */
async function afterBurn(ctx: ToolContext, intent: BridgeIntent, outcome: StepOutcome, target: BurnTarget): Promise<StepOutcome> {
  const burnTx = txHashOf(outcome, "burn");
  await recordBurnRow(ctx.app, { userId: ctx.owner.userId, operationId: ctx.operationId }, burnTx, target);
  return {
    ...outcome,
    result: { ...asObject(outcome.result), burn_tx: burnTx, amount: fromStroops(intent.amount), evm_address: intent.evmAddress },
    events: [burnedEvent(ctx.operationId, intent, burnTx)],
  };
}

/**
 * approved_only → burned, with mint_recipient and dest_domain of the burn (plan 5.4). "recorded": this
 * call moved the row; "already": an earlier call recorded this very burn; "not_recorded": logged, the
 * relayer will not mint it. The burn is final on chain whatever happens here, so callers never turn
 * a failed write into a failed step: the attested message can still be relayed by hand
 * (destination_caller is zero).
 */
export async function recordBurnRow(app: TransferRowApp, ids: TransferRowIds, burnTx: string, target: BurnTarget): Promise<"recorded" | "already" | "not_recorded"> {
  try {
    const row = await markTransferBurned(app.db, { ...ids, burnTx, mintRecipient: target.mintRecipient, destDomain: target.destDomain, now: new Date(app.clock.now()) });
    if (row) return "recorded";
    const existing = await getBridgeTransfer(app.db, ids.userId, ids.operationId);
    if (existing?.burnTx === burnTx) return "already";
    app.log.error({ ...ids, burnTx, status: existing?.status ?? null }, "bridge: the burn landed but its transfer row is not approved_only; the relayer will not mint it");
  } catch (err) {
    app.log.error({ ...ids, burnTx, err: errorMessage(err) }, "bridge: the burn landed but its transfer row could not be updated; the relayer will not mint it");
  }
  return "not_recorded";
}

export interface LandedBridgeTx {
  userId: string;
  operationId: string;
  /** operations.effects intent of the bridge operation, as stored. */
  intent: unknown;
  /** chain_txs.kind: the step label, "approve" or "burn". Other kinds are not bridge steps and are ignored. */
  kind: string;
  /** The Stellar transaction hash pera computed when it signed (64 hex). */
  hash: string;
}

/**
 * A bridge transaction found on chain after its step ended "unknown" (plan 5.2: the submit timed out,
 * or the process stopped after the signature). The step's execute() never saw it land, so
 * bridge_transfers did not move, and the relayer mints only burned rows: a burn that landed late would
 * stay burned on Stellar with nothing minted. The pipeline reaches this through bridgeTool.landed.
 *
 * The stored intent says what landed: pera computed the hash when it signed, and it signs only bridge
 * transactions it built from that intent and checked against it (decodedBurn). The relayer checks the
 * attested message against the row again before it mints.
 *
 * Brings bridge_transfers in line with a late approve (opens the approved_only row) or a late burn
 * (approved_only → burned, so the relayer mints it). Idempotent: a second call for the same
 * transaction changes nothing and returns no events. Returns the events to emit (bridge.burned once,
 * when this call recorded the burn). Throws bridge_intent_invalid / bridge_tx_hash_invalid for input
 * the caller should never pass; database problems are logged, never thrown.
 */
export async function bridgeTxLanded(app: TransferRowApp, tx: LandedBridgeTx): Promise<NonNullable<StepOutcome["events"]>> {
  if (tx.kind !== "approve" && tx.kind !== "burn") return [];
  const intent = parseBridgeIntent(tx.intent);
  const hash = tx.hash.toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(hash)) throw new PeraError("bridge_tx_hash_invalid", "a landed bridge transaction needs its 64-hex Stellar hash");
  const ids = { userId: tx.userId, operationId: tx.operationId };
  if (tx.kind === "approve") {
    await openTransferRow(app, ids, intent.amount, hash);
    return [];
  }
  const recorded = await recordBurnRow(app, ids, hash, { mintRecipient: intent.mintRecipient, destDomain: intent.destinationDomain });
  return recorded === "recorded" ? [burnedEvent(tx.operationId, intent, hash)] : [];
}

export const bridgeTool: ToolDefinition<BridgeInput, BridgeIntent> = {
  name: "bridge",
  title: "Bridge USDC to Base Sepolia",
  description:
    "Bridge USDC from the owner's Stellar testnet wallet to the owner's registered EVM address on Base Sepolia (Circle CCTP V2). " +
    "Only the address the owner registered in the pera dashboard can receive: another destination is denied and pera never picks a different one. " +
    "Two owner transactions (a USDC approve that lapses after about 10 minutes, then the burn) go through the owner's policy: " +
    "one approval card with two signatures, or no card inside an active grant that covers bridge. " +
    "Returns status submitted with the burn hash once USDC is burned on Stellar; the mint on Base Sepolia follows in about a minute: " +
    "call approval_status with the operation_id for the mint hash.",
  input: bridgeInput,

  requestFacts: (input) => factsOf(input),

  async resolve(input, ctx) {
    const facts = factsOf(input);
    const registered = ctx.policy.bridgeDestination?.toLowerCase() ?? null;
    if (registered === null) {
      throw new PeraError("bridge_destination_missing", "No EVM address is registered for bridging: the owner registers one in the pera dashboard first.");
    }
    // The policy denies this before resolve; never fall back to another address.
    if (facts.destination !== null && facts.destination !== registered) {
      throw new PeraError("bridge_destination_mismatch", "The destination is not the EVM address the owner registered.", { details: { destination: facts.destination } });
    }
    const bps = minimumFeeBps(await ctx.app.iris.fees(CCTP.stellarDomain, CCTP.baseSepoliaDomain), STANDARD_FINALITY_THRESHOLD);
    const plan = planBurn({ amount: BigInt(facts.amount), minimumFeeBps: bps, mintRecipient: registered });
    const intent: BridgeIntent = {
      amount: plan.amount.toString(),
      requested: facts.amount,
      dust: plan.dust.toString(),
      maxFee: plan.maxFee.toString(),
      minimumFeeBps: plan.minimumFeeBps,
      mintRecipient: evmAddressToBytes32Hex(plan.mintRecipient),
      destinationDomain: CCTP.baseSepoliaDomain,
      minFinality: STANDARD_FINALITY_THRESHOLD,
      evmAddress: plan.mintRecipient,
    };
    return { intent, facts };
  },

  steps: () => ["approve", "burn"],

  async build(rawIntent, index, done, ctx) {
    const intent = parseBridgeIntent(rawIntent);
    if (index === 0) return buildApprove(intent, ctx);
    if (index === 1) return buildBurn(intent, done, ctx);
    throw new PeraError("invalid_step", `bridge has two steps (approve, burn); there is no step ${index}`);
  },

  cardTitle(rawIntent) {
    const intent = parseBridgeIntent(rawIntent);
    return `Bridge ${usdc(intent.amount)} to ${shortEvm(intent.evmAddress)} on Base Sepolia`;
  },

  finish(rawIntent, outcomes) {
    const intent = parseBridgeIntent(rawIntent);
    const burn = outcomes[1];
    if (burn?.status !== "succeeded") throw new PeraError("bridge_burn_missing", "finish needs the succeeded burn step");
    const burnTx = txHashOf(burn, "burn");
    return {
      status: "submitted",
      result: { burn_tx: burnTx, amount: fromStroops(intent.amount), evm_address: intent.evmAddress, mint: "pending", iris: irisMessagesUrl(CCTP.stellarDomain, burnTx) },
    };
  },

  landed: (rawIntent, tx, ctx) =>
    bridgeTxLanded(ctx.app, { userId: ctx.owner.userId, operationId: ctx.operationId, intent: rawIntent, kind: tx.kind, hash: tx.hash }),
};
