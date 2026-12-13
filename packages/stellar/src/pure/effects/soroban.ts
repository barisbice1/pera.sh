import { extractBaseAddress, rpc } from "@stellar/stellar-sdk";
import type { OperationRecord, xdr } from "@stellar/stellar-sdk";
import { BASE_FEE_STROOPS } from "@pera/core/constants";
import type { DecodedEffects, DecodedOp } from "@pera/policy";
import { authSummary, walkAuthEntry, type SourceAccounts } from "./auth";
import type { EffectsCollector } from "./collector";
import { decodeEvents } from "./events";
import { describeHostFunction } from "./host-function";
import { scAddressToString, scValsToJson } from "./scval";
import { tokenCallEffect } from "./token-calls";

export type InvokeRecord = Extract<OperationRecord, { type: "invokeHostFunction" }>;

export interface SorobanOpResult {
  op: DecodedOp;
  hostFunction: NonNullable<DecodedEffects["hostFunction"]>;
  simulated: boolean;
  simulatedFee: string | null;
}

/**
 * Decodes an invokeHostFunction op. Calls: the root invocation, then every node of every auth
 * entry (the op's own entries, else the simulation's). With a successful simulation the flows
 * come from its events; without one from the owner-authorized auth trees, and the effects are
 * not certain.
 */
export function decodeInvokeHostFunction(
  rec: InvokeRecord,
  xdrType: string,
  index: number,
  txSource: string,
  simulation: rpc.Api.SimulateTransactionResponse | null,
  c: EffectsCollector,
): SorobanOpResult {
  const opSource = rec.source === undefined ? null : extractBaseAddress(rec.source);
  // Source-account credentials name the operation's source, which defaults to the transaction's.
  const source: SourceAccounts = { op: opSource ?? txSource, tx: txSource };
  const info = describeHostFunction(rec.func);
  const success = simulation !== null && rpc.Api.isSimulationSuccess(simulation) ? simulation : null;
  const ownAuth = rec.auth ?? [];
  const entries = ownAuth.length > 0 ? ownAuth : (success?.result?.auth ?? []);
  const staticFlows = success === null;

  if (info.invocation) {
    const { contract, fn, args } = info.invocation;
    const { json, lossless } = scValsToJson(args);
    // The owner signs the envelope that carries the root invocation when it is either source.
    const byOwner = source.op === c.owner || source.tx === c.owner;
    c.calls.push({ contract, fn, args: json, root: true, authorizedByOwner: byOwner, depth: 0 });
    c.touch(contract);
    if (byOwner && !lossless) c.uncertain(`the owner would invoke ${contract}.${fn} with arguments that cannot be decoded`);
    if (staticFlows && entries.length === 0 && byOwner) {
      // No auth entries yet (an unassembled transaction): a recording simulation would authorize
      // the root call with source-account credentials, so the root stands in for that tree.
      const effect = tokenCallEffect(contract, fn, args, c);
      if (effect) c.apply(effect);
    }
  }
  for (const entry of entries) {
    const signer = walkAuthEntry(entry, { source, staticFlows }, c);
    if (signer.ownerSigns && signer.expiration !== null) c.authExpirations.push(signer.expiration);
  }

  let simulatedFee: string | null = null;
  if (simulation === null) {
    c.uncertain("the Soroban transaction was not simulated: flows come from its authorization trees only");
  } else if (success === null) {
    const error = "error" in simulation ? String(simulation.error) : "unknown error";
    // First line only (the rest is the event log), capped: notes are stored and shown on cards.
    c.uncertain(`the simulation failed: ${(error.split("\n")[0] ?? error).slice(0, 300)}`);
  } else {
    // simulatedFee = minResourceFee + 100: the inclusion fee is the 100-stroop base fee of the single
    // operation (what assembleTransaction declares for a fee-100 transaction).
    const resourceFee = String(success.minResourceFee);
    if (/^\d{1,20}$/.test(resourceFee)) simulatedFee = (BigInt(resourceFee) + BigInt(BASE_FEE_STROOPS)).toString();
    else c.uncertain(`the simulation's minResourceFee is not an amount: "${resourceFee.slice(0, 40)}"`);
    decodeEvents(success.events, c);
    c.settleExpected();
    const footprint = success.transactionData.getFootprint();
    for (const key of [...footprint.readOnly, ...footprint.readWrite]) touchLedgerKey(key, c);
    for (const change of success.stateChanges ?? []) touchLedgerKey(change.key, c);
    if (rpc.Api.isSimulationRestore(success)) c.note("the simulation needs archived ledger entries restored first");
  }

  return {
    op: { index, type: xdrType, source: opSource, details: { hostFunction: info.kind, ...info.details, auth: authSummary(ownAuth, source, c.owner) } },
    hostFunction: info.kind,
    simulated: success !== null,
    simulatedFee,
  };
}

/** Contract-data keys name the contracts a transaction touches (nonce keys may name accounts: touch ignores them). */
export function touchLedgerKey(key: xdr.LedgerKey, c: EffectsCollector): void {
  if (key.type === "contractData") c.touch(scAddressToString(key.contractData.contract));
}
