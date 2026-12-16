/**
 * write with owner authorizations. A recording simulation that returns address-credential entries for
 * the owner (rather than source-account credentials) means the call needs the owner's signature on
 * each entry as well as on the transaction. execute signs the entries first, until a near ledger,
 * then simulates and assembles the call again with them (verifying a signature costs resources) and
 * signs that transaction. The card comes from a preview of the call with the entries' expiration set
 * and the resource fee counted twice, so the transaction finally signed never costs more than shown.
 * When the call with the signed entries no longer simulates or would do more than the card showed,
 * nothing is submitted and the outcome is unknown: the entries left pera and stay valid until their ledger.
 */
import { BASE_FEE_STROOPS, LEDGER_SECONDS, NETWORK_PASSPHRASE } from "@pera/core/constants";
import { PeraError } from "@pera/core/errors";
import { formatAmount, type ContractRegistry, type DecodedEffects } from "@pera/policy";
import { assemble } from "@pera/stellar";
import { Account, Operation, TransactionBuilder, rpc, xdr, type Transaction } from "@stellar/stellar-sdk";
import { authValidUntil, entryCredentials, signOwnerEntry, withSignatureExpiration } from "./sign-auth";
import { cardItem, decodeWarnings } from "./sign-card";
import { maxTimeOf } from "./sign-tx";
import { decodeTx, signAndSubmit } from "./steps";
import type { BuiltStep, StepOutcome, StepSigner, ToolContext } from "./types";
import { simulationFailure, withReturnValue, writeSummary, type WriteIntent } from "./write-call";

const BASE_FEE = BigInt(BASE_FEE_STROOPS);

function invokeAuth(tx: Transaction): xdr.SorobanAuthorizationEntry[] {
  const op = tx.operations[0];
  if (tx.operations.length !== 1 || op?.type !== "invokeHostFunction") throw new PeraError("invalid_step", "expected a transaction with a single contract call");
  return op.auth ?? [];
}

function isOwnerEntry(entry: xdr.SorobanAuthorizationEntry, owner: string): boolean {
  const c = entryCredentials(entry);
  return c.kind === "address" && !c.delegated && c.address === owner;
}

/**
 * How many of the call's authorization entries need the owner's own signature. Source-account entries
 * ride on the transaction's signature. An entry for another address, or one with delegated (CAP-71)
 * signatures, needs a signer pera does not have: PeraError, nothing is built.
 */
export function ownerAuthEntries(intent: WriteIntent, tx: Transaction, owner: string): number {
  let count = 0;
  for (const entry of invokeAuth(tx)) {
    const c = entryCredentials(entry);
    if (c.kind === "source_account") continue;
    if (c.delegated) {
      throw new PeraError("auth_entry_unsupported", `${intent.fn} on ${intent.contract} needs an authorization with delegated signatures (CAP-71), which pera does not support.`, {
        details: { contract: intent.contract, fn: intent.fn, address: c.address },
      });
    }
    if (c.address !== owner) {
      throw new PeraError("foreign_auth_required", `${intent.fn} on ${intent.contract} also needs an authorization from ${c.address}, which pera cannot sign.`, {
        details: { contract: intent.contract, fn: intent.fn, address: c.address },
      });
    }
    count++;
  }
  return count;
}

/** The same call (source, sequence, time bounds, host function) with these entries, not assembled. */
function callWithAuth(base: Transaction, auth: xdr.SorobanAuthorizationEntry[], fee: bigint): Transaction {
  const op = base.operations[0];
  if (op?.type !== "invokeHostFunction") throw new PeraError("invalid_step", "expected a transaction with a single contract call");
  return new TransactionBuilder(new Account(base.source, (BigInt(base.sequence) - 1n).toString()), {
    fee: fee.toString(),
    networkPassphrase: NETWORK_PASSPHRASE,
    timebounds: { minTime: base.timeBounds?.minTime ?? 0, maxTime: base.timeBounds?.maxTime ?? 0 },
  })
    .addOperation(Operation.invokeHostFunction({ func: op.func, auth }))
    .build();
}

/**
 * How the transaction signed in execute would do more than the card showed: more of an asset leaving
 * the owner, a new recipient or spender, a longer allowance, a higher fee, effects no longer decoded.
 */
function effectsGrowth(shown: DecodedEffects, final: DecodedEffects, registry: ContractRegistry): string | null {
  const totals = (e: DecodedEffects): Map<string, bigint> => {
    const m = new Map<string, bigint>();
    for (const f of e.outflows) m.set(f.asset, (m.get(f.asset) ?? 0n) + BigInt(f.amount));
    for (const a of e.allowances) m.set(a.asset, (m.get(a.asset) ?? 0n) + BigInt(a.amount));
    return m;
  };
  const before = totals(shown);
  for (const [asset, amount] of totals(final)) {
    const was = before.get(asset) ?? 0n;
    if (amount > was) return `it would move ${formatAmount(asset, amount, registry)} instead of ${formatAmount(asset, was, registry)}`;
  }
  const parties = new Set([...shown.outflows.map((f) => f.counterparty), ...shown.allowances.map((a) => a.spender)]);
  const stranger = [...final.outflows.map((f) => f.counterparty), ...final.allowances.map((a) => a.spender)].find((p) => !parties.has(p));
  if (stranger !== undefined) return `it would pay or approve ${stranger}`;
  for (const a of final.allowances) {
    const same = shown.allowances.filter((s) => s.asset === a.asset && s.spender === a.spender).map((s) => s.expirationLedger);
    if (same.length === 0 || a.expirationLedger > Math.max(...same)) return `it would approve ${a.spender} until ledger ${a.expirationLedger}`;
  }
  if (BigInt(final.declaredFee ?? "0") > BigInt(shown.declaredFee ?? "0")) return `its fee would be ${final.declaredFee} stroops, above the ${shown.declaredFee} shown`;
  if (shown.fullyDecoded && !final.fullyDecoded) return "its effects could no longer be fully decoded";
  return null;
}

/** `text` ending as a sentence, so another one can follow it. */
const sentence = (text: string): string => (/[.!?]$/.test(text.trim()) ? text.trim() : `${text.trim()}.`);

/**
 * execute stopped after signing the owner's entries: they went to the RPC with the second simulation
 * and stay usable until ledger `validUntil` (about `until`, ISO). Nothing was submitted, yet the
 * outcome is unknown, so the spend stays counted until then and the assistant is told not to retry.
 */
function signedNotSubmitted(code: string, reason: string, validUntil: number, until: string): StepOutcome {
  return {
    status: "unknown",
    chainTxs: [],
    result: null,
    error: { code, message: `${sentence(reason)} The authorizations were signed but not submitted; they stay valid until ledger ${validUntil}. Do not retry.` },
    unsubmitted: { kind: "auth_entry", hash: null, validUntil: until },
  };
}

export interface OwnerAuthStepParams {
  tctx: ToolContext;
  intent: WriteIntent;
  /** The assembled call from ownerSorobanCall: its auth entries are the simulation's. */
  call: Transaction;
  simulation: rpc.Api.SimulateTransactionSuccessResponse;
}

/**
 * The step for a call with at least one entry the owner signs (PeraError invalid_step otherwise: write
 * builds a plain transaction step then). execute signs those entries before anything can refuse.
 */
export function ownerAuthStep(p: OwnerAuthStepParams): BuiltStep {
  const { tctx, intent, call, simulation } = p;
  const owner = tctx.owner.address;
  const entries = invokeAuth(call);
  const count = entries.filter((e) => isOwnerEntry(e, owner)).length;
  if (count === 0) throw new PeraError("invalid_step", `${intent.fn} on ${intent.contract} has no authorization for the owner to sign`);
  const validUntil = authValidUntil(0, simulation.latestLedger);
  // When the signatures stop working: one ledger every LEDGER_SECONDS from the simulation's.
  const until = new Date(tctx.app.clock.now() + (validUntil - simulation.latestLedger) * LEDGER_SECONDS * 1000).toISOString();
  if (!/^\d{1,20}$/.test(simulation.minResourceFee)) throw new PeraError("simulation_invalid", "the simulation's minResourceFee is not an amount");
  // The preview declares 100 + 2 × minResourceFee (within policy rule 4 p): the signed entries' cost is covered.
  const preview = assemble(
    callWithAuth(call, entries.map((e) => (isOwnerEntry(e, owner) ? withSignatureExpiration(e, validUntil) : e)), BASE_FEE + BigInt(simulation.minResourceFee)),
    simulation,
  );
  const effects = decodeTx(tctx, preview.toXDR(), simulation);
  const maxTime = maxTimeOf(call);
  const authorizations = cardItem("Authorizations", `${count} signed by the owner before the transaction, valid until ledger ${validUntil}`);
  return {
    label: intent.fn,
    effects,
    staleAt: maxTime * 1000,
    summary: writeSummary(tctx, intent, effects, simulation, maxTime, [authorizations]),
    warnings: decodeWarnings(effects),
    async execute(signer: StepSigner): Promise<StepOutcome> {
      const signed: xdr.SorobanAuthorizationEntry[] = [];
      for (const entry of entries) {
        if (!isOwnerEntry(entry, owner)) {
          signed.push(entry);
          continue;
        }
        signed.push(xdr.SorobanAuthorizationEntry.fromXDR(await signOwnerEntry(tctx, signer, entry.toXDR("base64"), validUntil), "base64"));
      }
      // From here on the owner's signed entries exist: a refusal is an unknown outcome, never a failure.
      const raw = callWithAuth(call, signed, BASE_FEE);
      const again = await tctx.app.stellar.simulate(raw);
      if (!rpc.Api.isSimulationSuccess(again) || rpc.Api.isSimulationRestore(again)) {
        const e = simulationFailure(intent, again);
        return signedNotSubmitted(e.code, e.message, validUntil, until);
      }
      const final = assemble(raw, again).toXDR();
      const growth = effectsGrowth(effects, decodeTx(tctx, final, again), tctx.app.registry);
      if (growth !== null) return signedNotSubmitted("effects_changed", `With the authorizations signed, ${growth}.`, validUntil, until);
      return withReturnValue(await signAndSubmit(tctx, signer, final, { kind: "write" }));
    },
  };
}
