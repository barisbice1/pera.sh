/**
 * Shared step helpers for the tools (plan 5.3, 5.4): build an owner-sourced Soroban call against
 * fresh chain state, decode what it does, sign it with whichever signer the pipeline passes (ask or
 * auto) and turn the network's answer into a StepOutcome. Hashes are always computed here, on the
 * testnet passphrase; a signer only ever receives a hash pera computed itself.
 */
import { stellarTxUrl } from "@pera/core/explorer";
import { PeraError } from "@pera/core/errors";
import type { DecodedEffects } from "@pera/policy";
import { assemble, attachSignature, buildContractCallTx, decodeTransaction, scValToJson, txHashHex, txPreconditions, type SubmitResult } from "@pera/stellar";
import { rpc, type Transaction, type xdr } from "@stellar/stellar-sdk";
import type { BuiltStep, CardItem, ChainTxRecord, StepOutcome, StepSigner, ToolContext } from "./types";

const NETWORK = "stellar:testnet" as const;

export interface OwnerSorobanCall {
  contract: string;
  fn: string;
  args: xdr.ScVal[];
  /** Validity window in seconds, 1-300 (default 300, the most rule 4 allows). */
  timeoutSec?: number;
}

export interface OwnerSorobanCallResult {
  /** Assembled when the simulation succeeded; the unassembled transaction when it failed. */
  tx: Transaction;
  xdr: string;
  hashHex: string;
  simulation: rpc.Api.SimulateTransactionResponse;
  latestLedger: number;
  /** The simulation failed or needs a restore first: nothing to sign; the effects decoder reports why. */
  failed: boolean;
}

/**
 * The owner calls contract.fn: fresh sequence, time bounds from ctx.clock, simulation, assembly.
 * A contract error is a normal result (failed: true), never a throw; network errors still throw.
 */
export async function ownerSorobanCall(tctx: ToolContext, call: OwnerSorobanCall): Promise<OwnerSorobanCallResult> {
  const { app, owner } = tctx;
  const sequence = await app.stellar.accountSequence(owner.address);
  const raw = buildContractCallTx({
    source: owner.address,
    sequence,
    contract: call.contract,
    fn: call.fn,
    args: call.args,
    nowSec: Math.floor(app.clock.now() / 1000),
    ...(call.timeoutSec === undefined ? {} : { timeoutSec: call.timeoutSec }),
  });
  const simulation = await app.stellar.simulate(raw);
  // A restore-required simulation succeeds but the call would fail on archived entries: not signable either.
  const failed = !rpc.Api.isSimulationSuccess(simulation) || rpc.Api.isSimulationRestore(simulation);
  const tx = failed ? raw : assemble(raw, simulation);
  const envelope = tx.toXDR();
  return { tx, xdr: envelope, hashHex: txHashHex(envelope), simulation, latestLedger: simulation.latestLedger, failed };
}

/** What the envelope does for the owner (fee bumps unwrap; Soroban flows come from the simulation). */
export function decodeTx(tctx: ToolContext, envelopeXdr: string, simulation?: rpc.Api.SimulateTransactionResponse | null): DecodedEffects {
  return decodeTransaction(envelopeXdr, { owner: tctx.owner.address, registry: tctx.app.registry, simulation: simulation ?? null });
}

/**
 * Asks the signer for the owner's signature over the testnet hash computed here and attaches it.
 * attachSignature verifies it, so a wrong signature throws PeraError("bad_signature").
 */
export async function signTx(tctx: ToolContext, signer: StepSigner, envelopeXdr: string): Promise<{ xdr: string; hashHex: string }> {
  const hashHex = txHashHex(envelopeXdr);
  const signature = await signer.sign({ kind: "tx", xdr: envelopeXdr, hashHex });
  return { xdr: attachSignature(envelopeXdr, tctx.owner.address, signature), hashHex };
}

/** Signs, submits and maps the answer. Chain-level failures are outcomes; only signer and programming errors throw. */
export async function signAndSubmit(tctx: ToolContext, signer: StepSigner, envelopeXdr: string, opts: { kind: string }): Promise<StepOutcome> {
  const signed = await signTx(tctx, signer, envelopeXdr);
  return submitOutcome(await tctx.app.stellar.submit(signed.xdr), opts.kind);
}

function failureMessage(code: string, operationCodes: string[], rejected: boolean): string {
  if (code === "tx_bad_seq") return "The account's sequence number moved before this transaction reached the network (tx_bad_seq).";
  if (code === "tx_too_late") return "The transaction expired before it reached the network (tx_too_late).";
  const codes = [code, ...operationCodes].join(", ");
  return rejected ? `The network refused the transaction (${codes}); nothing was charged.` : `The transaction failed on chain (${codes}); its fee was charged.`;
}

/** SubmitResult → StepOutcome. "unknown" stays unknown (plan 5.2): it may still land, so it is never reported as failed. */
export function submitOutcome(result: SubmitResult, kind: string): StepOutcome {
  const chainTxs = (status: ChainTxRecord["status"]): ChainTxRecord[] => [{ network: NETWORK, hash: result.hash, kind, status }];
  switch (result.status) {
    case "success":
      return {
        status: "succeeded",
        chainTxs: chainTxs("succeeded"),
        result: { hash: result.hash, ledger: result.ledger ?? null, ...(result.returnValue ? { return_value: scValToJson(result.returnValue) } : {}) },
      };
    case "failed": {
      const code = result.resultCode ?? "tx_failed";
      const operationCodes = result.operationCodes ?? [];
      const rejected = result.rejected ?? false;
      return {
        status: "failed",
        chainTxs: chainTxs("failed"),
        result: { hash: result.hash, ledger: result.ledger ?? null, result_code: code, operation_codes: operationCodes, rejected },
        error: { code, message: failureMessage(code, operationCodes, rejected) },
        ...(code === "tx_bad_seq" ? { badSequence: true } : {}),
      };
    }
    case "unknown":
      return {
        status: "unknown",
        chainTxs: chainTxs("unknown"),
        result: { hash: result.hash },
        error: { code: "tx_unknown", message: "No outcome yet: the transaction may still be applied. Do not resubmit; check again later." },
      };
  }
}

export interface TxStepParams {
  tctx: ToolContext;
  label: string;
  /** chain_txs kind, e.g. "payment", "swap", "write". */
  kind: string;
  xdr: string;
  /** Must be txHashHex(xdr); checked, so a step never asks for a signature over another hash. */
  hashHex: string;
  effects: DecodedEffects;
  staleAt: number | null;
  summary: CardItem[];
  warnings: string[];
  minOut?: { asset: string; amount: string } | null;
  /** false: sign only and hand the signed envelope back (sign tool, submit: false). Default true. */
  submit?: boolean;
}

/** A BuiltStep for one owner transaction: execute() signs it and submits it, or only signs it. */
export function txStep(p: TxStepParams): BuiltStep {
  const hashHex = txHashHex(p.xdr);
  if (p.hashHex.toLowerCase() !== hashHex) throw new PeraError("hash_mismatch", "hashHex is not the testnet hash of this transaction");
  const step: BuiltStep = {
    label: p.label,
    effects: p.effects,
    staleAt: p.staleAt,
    summary: p.summary,
    warnings: p.warnings,
    execute: (signer) => (p.submit === false ? signOnly(p.tctx, signer, p.xdr) : signAndSubmit(p.tctx, signer, p.xdr, { kind: p.kind })),
  };
  if (p.minOut !== undefined) step.minOut = p.minOut;
  return step;
}

/** Plan 5.2: an unsubmitted transaction counts as spent until its maxTime passes without the hash landing. */
async function signOnly(tctx: ToolContext, signer: StepSigner, envelopeXdr: string): Promise<StepOutcome> {
  const signed = await signTx(tctx, signer, envelopeXdr);
  const maxTime = txPreconditions(signed.xdr).timeBounds?.maxTime ?? "0";
  const validUntil = maxTime === "0" ? null : new Date(Number(maxTime) * 1000).toISOString();
  return {
    status: "succeeded",
    chainTxs: [],
    result: { signed_xdr: signed.xdr, hash: signed.hashHex },
    unsubmitted: { kind: "tx", hash: signed.hashHex, validUntil },
  };
}

/** stellar.expert link of a testnet transaction, for card items and tool results. */
export function txExplorerUrl(hashHex: string): string {
  if (typeof hashHex !== "string" || !/^[0-9a-fA-F]{64}$/.test(hashHex)) throw new PeraError("invalid_hash", "expected a transaction hash: 64 hex characters");
  return stellarTxUrl(hashHex.toLowerCase());
}
