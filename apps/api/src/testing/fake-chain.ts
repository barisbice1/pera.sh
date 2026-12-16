/**
 * FakeChain: an in-memory Stellar testnet behind the StellarGateway interface (plan 7 offline
 * layer). Tool and pipeline tests run against it instead of RPC and Horizon. It is strict on
 * purpose: an envelope is accepted only if the real network would accept it (time bounds against
 * the ledger close time, sequence, signatures over the testnet hash, fee balance), so a test that
 * passes here is not passing by luck. It holds no key: it verifies signatures with public keys only;
 * owner signatures come from FakePrivyGateway.ownerSign.
 *
 * Results mirror @pera/stellar's submitTransaction: Soroban envelopes report like the RPC path (XDR
 * operation names, ledger, returnValue), classic ones like Horizon (op_* names, no ledger on a
 * failure). lookup() mirrors waitForTx (RPC getTransaction: XDR operation names, no `via`).
 */
import {
  Address,
  Asset,
  FeeBumpTransaction,
  Keypair,
  LiquidityPoolAsset,
  SorobanDataBuilder,
  StrKey,
  buildAuthorizationEntryPreimage,
  contract,
  extractBaseAddress,
  hash,
  rpc,
  scValToNative,
  xdr,
  type Transaction,
} from "@stellar/stellar-sdk";
import { BASE_FEE_STROOPS, LEDGER_SECONDS, NETWORK_PASSPHRASE, PeraError, USDC, XLM_SAC, toStroops } from "@pera/core";
import type { AuthorizedTransferQuery, AuthorizedTransferResult, Balances, ClassicBalance, SubmitResult, TokenBalance } from "@pera/stellar";
import { GRANT_DATA_NAME, parseGrantRecordValue, parseTxEnvelope, txPreconditions } from "@pera/stellar/pure";
import { addr, event, i128, instanceKey, str, sym, u32 } from "@pera/stellar/testing";
import type { StrictSendPath, StrictSendQuery } from "@pera/swap";
import type { Clock, StellarGateway } from "../context";

// ---------------------------------------------------------------------------
// Constants and small helpers
// ---------------------------------------------------------------------------

/** Stroops in one XLM. */
export const STROOPS_PER_XLM = 10_000_000n;
/** What fund() and friendbot() give a new account: 10,000 XLM, like Friendbot. */
export const FRIENDBOT_STROOPS = 10_000n * STROOPS_PER_XLM;
/** 0.5 XLM per base reserve; an account needs (2 + subentries) of them. */
export const BASE_RESERVE_STROOPS = 5_000_000n;
/** minResourceFee of the default simulation (stroops). */
export const DEFAULT_RESOURCE_FEE = 50_000n;
/** Default first ledger of a FakeChain. */
export const DEFAULT_START_LEDGER = 1_000_000;

const INT64_MAX = (1n << 63n) - 1n;
const I128_MAX = (1n << 127n) - 1n;
const BASE_FEE = BigInt(BASE_FEE_STROOPS);
const LEDGER_MS = LEDGER_SECONDS * 1000;

/** Result codes for which the network applied the transaction (fee charged, sequence consumed), as in submitTransaction. */
const APPLIED_CODES = new Set(["tx_success", "tx_failed", "tx_fee_bump_inner_success", "tx_fee_bump_inner_failed"]);

/** Circle testnet USDC as a classic asset. */
export const TESTNET_USDC = new Asset(USDC.code, USDC.issuer);

/** An asset, or "USDC" (Circle testnet USDC) / "XLM" (native). */
export type AssetLike = Asset | "USDC" | "XLM";
/** Stroops (or token units) as bigint, safe integer or base-10 string. */
export type AmountLike = bigint | number | string;

const toAsset = (a: AssetLike): Asset => (a === "USDC" ? TESTNET_USDC : a === "XLM" ? Asset.native() : a);

/** "native" or "CODE:ISSUER" (SEP-11), how CAP-67 SAC events and the registry name an asset. */
export const sacAssetName = (asset: Asset): string => (asset.isNative() ? "native" : `${asset.getCode()}:${asset.getIssuer()}`);

const sacIds = new Map<string, string>();
/** The asset's Stellar Asset Contract id on testnet (cached: it hashes a preimage). */
export function sacContractId(asset: AssetLike): string {
  const a = toAsset(asset);
  const key = sacAssetName(a);
  let id = sacIds.get(key);
  if (id === undefined) {
    id = a.contractId(NETWORK_PASSPHRASE);
    sacIds.set(key, id);
  }
  return id;
}

function setupAmount(v: AmountLike, what: string, max: bigint = INT64_MAX): bigint {
  let n: bigint | null = null;
  if (typeof v === "bigint") n = v;
  else if (typeof v === "number" && Number.isSafeInteger(v)) n = BigInt(v);
  else if (typeof v === "string" && /^[0-9]{1,39}$/.test(v)) n = BigInt(v);
  if (n === null || n < 0n || n > max) throw new Error(`FakeChain: ${what} must be a whole, non-negative amount up to ${max}, got ${String(v)}`);
  return n;
}

function setupAccountId(address: string): void {
  if (typeof address !== "string" || !StrKey.isValidEd25519PublicKey(address)) throw new Error(`FakeChain: not a G… account id: ${String(address)}`);
}

function setupContractId(id: string): void {
  if (typeof id !== "string" || !StrKey.isValidContract(id)) throw new Error(`FakeChain: not a C… contract id: ${String(id)}`);
}

function setupHolder(address: string): void {
  if (typeof address !== "string" || !(StrKey.isValidEd25519PublicKey(address) || StrKey.isValidContract(address))) {
    throw new Error(`FakeChain: not a G… or C… address: ${String(address)}`);
  }
}

// The same validation errors as @pera/stellar (its validate.ts is not exported).
function assertAccountId(address: unknown, field: string): asserts address is string {
  if (typeof address !== "string" || !StrKey.isValidEd25519PublicKey(address)) {
    throw new PeraError("invalid_address", `${field} must be a Stellar account id (G…)`, { details: { field } });
  }
}

function assertContractId(address: unknown, field: string): asserts address is string {
  if (typeof address !== "string" || !StrKey.isValidContract(address)) {
    throw new PeraError("invalid_contract", `${field} must be a Soroban contract id (C…)`, { details: { field } });
  }
}

/** A 7-decimal amount from an SDK operation record ("1.5000000", possibly negative in a malformed op). */
const opAmount = (value: string): bigint => (value.startsWith("-") ? -toStroops(value.slice(1)) : toStroops(value));

const minBig = (a: bigint, b: bigint): bigint => (a < b ? a : b);

// ---------------------------------------------------------------------------
// Ledger state
// ---------------------------------------------------------------------------

interface TrustlineEntry {
  asset: Asset;
  balance: bigint;
  limit: bigint;
}

interface AccountEntry {
  balance: bigint;
  seq: bigint;
  /** Ledger and close time of the last sequence change (minSeqLedgerGap / minSeqAge). */
  seqLedger: number;
  seqTime: number;
  /** Keyed by sacAssetName; insertion order is the order balances() lists them. */
  trustlines: Map<string, TrustlineEntry>;
  data: Map<string, Buffer>;
}

interface TokenEntry {
  decimals: number | undefined;
  symbol: string | undefined;
  balances: Map<string, bigint>;
}

interface LedgerState {
  accounts: Map<string, AccountEntry>;
  /** SEP-41 tokens that are not Stellar Asset Contracts. */
  tokens: Map<string, TokenEntry>;
  /** SAC balances of contract (C…) holders, by SAC id. */
  sacHoldings: Map<string, Map<string, bigint>>;
  /** Consumed Soroban authorization nonces ("address:nonce"). */
  nonces: Set<string>;
}

const emptyState = (): LedgerState => ({ accounts: new Map(), tokens: new Map(), sacHoldings: new Map(), nonces: new Set() });

function cloneState(s: LedgerState): LedgerState {
  return {
    accounts: new Map(
      [...s.accounts].map(([k, a]) => [k, { ...a, trustlines: new Map([...a.trustlines].map(([tk, t]) => [tk, { ...t }])), data: new Map(a.data) }]),
    ),
    tokens: new Map([...s.tokens].map(([k, t]) => [k, { ...t, balances: new Map(t.balances) }])),
    sacHoldings: new Map([...s.sacHoldings].map(([k, m]) => [k, new Map(m)])),
    nonces: new Set(s.nonces),
  };
}

const subentries = (a: AccountEntry): number => a.trustlines.size + a.data.size;
const minBalance = (a: AccountEntry, extra = 0): bigint => (2n + BigInt(subentries(a) + extra)) * BASE_RESERVE_STROOPS;
/** XLM above the reserve: what fees and native payments may spend. */
const available = (a: AccountEntry): bigint => a.balance - minBalance(a);

// ---------------------------------------------------------------------------
// Simulation replies
// ---------------------------------------------------------------------------

/**
 * A simulation described by its parts; the FakeChain fills in latestLedger (its current ledger)
 * and a footprint/resource fee that assemble() accepts.
 */
export interface SimulationSpec {
  /** Makes it a failed simulation, e.g. "HostError: Error(Contract, #10)". */
  error?: string;
  /** base64 DiagnosticEvents (sacTransferEvent, sep41TransferEvent, …). */
  events?: string[];
  /** Authorization entries the recording simulation would return. */
  auth?: xdr.SorobanAuthorizationEntry[];
  /** Return value (default void). */
  retval?: xdr.ScVal;
  /** Stroops (default DEFAULT_RESOURCE_FEE). */
  minResourceFee?: AmountLike;
  readOnly?: xdr.LedgerKey[];
  readWrite?: xdr.LedgerKey[];
  /** Archived entries must be restored first (adds a restorePreamble). */
  restore?: boolean;
}

/** A spec, or a parsed response (rpc.parseRawSimulation output, e.g. @pera/stellar/testing simulation()), returned unchanged. */
export type SimulationReply = SimulationSpec | rpc.Api.SimulateTransactionResponse;
export type SimulateHandler = (tx: Transaction) => SimulationReply | undefined;

let simulationIds = 0;

/** A parsed simulation response at `latestLedger`, as rpc.Server#simulateTransaction returns it. */
export function buildSimulation(spec: SimulationSpec, latestLedger: number): rpc.Api.SimulateTransactionResponse {
  const id = String(++simulationIds);
  const events = spec.events ?? [];
  if (spec.error !== undefined) return rpc.parseRawSimulation({ id, latestLedger, error: spec.error, events });
  const fee = spec.minResourceFee === undefined ? DEFAULT_RESOURCE_FEE : setupAmount(spec.minResourceFee, "minResourceFee");
  // On the real RPC transactionData.resourceFee equals minResourceFee; assemble() adds it to the fee.
  const transactionData = new SorobanDataBuilder()
    .setFootprint(spec.readOnly ?? [], spec.readWrite ?? [])
    .setResourceFee(fee)
    .build()
    .toXDR("base64");
  return rpc.parseRawSimulation({
    id,
    latestLedger,
    minResourceFee: fee.toString(),
    transactionData,
    events,
    results: [{ auth: (spec.auth ?? []).map((e) => e.toXDR("base64")), xdr: (spec.retval ?? xdr.ScVal.scvVoid()).toXDR("base64") }],
    ...(spec.restore ? { restorePreamble: { minResourceFee: "300", transactionData } } : {}),
  });
}

const isParsedSimulation = (r: SimulationReply): r is rpc.Api.SimulateTransactionResponse => (r as { _parsed?: unknown })._parsed === true;

// ---------------------------------------------------------------------------
// Token event builders (CAP-67 SAC and SEP-41 shapes the effects decoder reads)
// ---------------------------------------------------------------------------

const amountScVal = (amount: AmountLike): xdr.ScVal => i128(setupAmount(amount, "amount", I128_MAX));

/** SAC transfer event: topics [transfer, from, to, "CODE:ISSUER"|"native"], emitted by the asset's SAC (a verified SAC flow). */
export function sacTransferEvent(asset: AssetLike, from: string, to: string, amount: AmountLike): string {
  const a = toAsset(asset);
  return event(sacContractId(a), [sym("transfer"), addr(from), addr(to), str(sacAssetName(a))], amountScVal(amount));
}

/** SEP-41 transfer event: topics [transfer, from, to]; data i128, or CAP-67's {amount, to_muxed_id} map for a muxed recipient. */
export function sep41TransferEvent(token: string, from: string, to: string, amount: AmountLike, opts: { toMuxedId?: bigint } = {}): string {
  const data =
    opts.toMuxedId === undefined
      ? amountScVal(amount)
      : xdr.ScVal.scvMap([
          new xdr.ScMapEntry({ key: sym("amount"), val: amountScVal(amount) }),
          new xdr.ScMapEntry({ key: sym("to_muxed_id"), val: xdr.ScVal.scvU64(opts.toMuxedId) }),
        ]);
  return event(token, [sym("transfer"), addr(from), addr(to)], data);
}

/** SAC approve event: topics [approve, from, spender, asset], data [amount, live_until_ledger]. */
export function sacApproveEvent(asset: AssetLike, from: string, spender: string, amount: AmountLike, liveUntilLedger: number): string {
  const a = toAsset(asset);
  return event(sacContractId(a), [sym("approve"), addr(from), addr(spender), str(sacAssetName(a))], xdr.ScVal.scvVec([amountScVal(amount), u32(liveUntilLedger)]));
}

/** SEP-41 approve event: topics [approve, from, spender], data [amount, live_until_ledger]. */
export function sep41ApproveEvent(token: string, from: string, spender: string, amount: AmountLike, liveUntilLedger: number): string {
  return event(token, [sym("approve"), addr(from), addr(spender)], xdr.ScVal.scvVec([amountScVal(amount), u32(liveUntilLedger)]));
}

// ---------------------------------------------------------------------------
// Contract specs
// ---------------------------------------------------------------------------

export type SpecType = "address" | "bool" | "bytes" | "i128" | "i64" | "string" | "symbol" | "u32" | "u64" | "u128" | "void";

export interface SpecFunction {
  name: string;
  inputs?: { name: string; type: SpecType }[];
  output?: SpecType;
}

const SPEC_TYPES: Record<SpecType, () => xdr.ScSpecTypeDef> = {
  address: () => xdr.ScSpecTypeDef.scSpecTypeAddress(),
  bool: () => xdr.ScSpecTypeDef.scSpecTypeBool(),
  bytes: () => xdr.ScSpecTypeDef.scSpecTypeBytes(),
  i128: () => xdr.ScSpecTypeDef.scSpecTypeI128(),
  i64: () => xdr.ScSpecTypeDef.scSpecTypeI64(),
  string: () => xdr.ScSpecTypeDef.scSpecTypeString(),
  symbol: () => xdr.ScSpecTypeDef.scSpecTypeSymbol(),
  u32: () => xdr.ScSpecTypeDef.scSpecTypeU32(),
  u64: () => xdr.ScSpecTypeDef.scSpecTypeU64(),
  u128: () => xdr.ScSpecTypeDef.scSpecTypeU128(),
  void: () => xdr.ScSpecTypeDef.scSpecTypeVoid(),
};

/** A contract.Spec from a short function list, for registerContractSpec (contracts whose Wasm the kit does not have). */
export function contractSpecOf(functions: SpecFunction[]): contract.Spec {
  const entries = functions.map((f) =>
    xdr.ScSpecEntry.scSpecEntryFunctionV0(
      new xdr.ScSpecFunctionV0({
        doc: "",
        name: f.name,
        inputs: (f.inputs ?? []).map((i) => new xdr.ScSpecFunctionInputV0({ doc: "", name: i.name, type: SPEC_TYPES[i.type]() })),
        outputs: f.output === undefined || f.output === "void" ? [] : [SPEC_TYPES[f.output]()],
      }),
    ),
  );
  return new contract.Spec(entries.map((e) => e.toXDR("base64")));
}

// ---------------------------------------------------------------------------
// Operation results
// ---------------------------------------------------------------------------

/** XDR result names (what RPC getTransaction yields) → Horizon's op_* names (what a classic submit yields). */
const HORIZON_OP_CODES: Record<string, string> = {
  op_no_account: "op_no_source_account",
  create_account_success: "op_success",
  create_account_malformed: "op_malformed",
  create_account_underfunded: "op_underfunded",
  create_account_low_reserve: "op_low_reserve",
  create_account_already_exist: "op_already_exists",
  payment_success: "op_success",
  payment_malformed: "op_malformed",
  payment_underfunded: "op_underfunded",
  payment_src_no_trust: "op_src_no_trust",
  payment_no_destination: "op_no_destination",
  payment_no_trust: "op_no_trust",
  payment_line_full: "op_line_full",
  change_trust_success: "op_success",
  change_trust_malformed: "op_malformed",
  change_trust_no_issuer: "op_no_issuer",
  change_trust_invalid_limit: "op_invalid_limit",
  change_trust_low_reserve: "op_low_reserve",
  change_trust_trust_line_missing: "op_trust_line_missing",
  manage_data_success: "op_success",
  manage_data_name_not_found: "op_data_name_not_found",
  manage_data_low_reserve: "op_low_reserve",
  manage_data_invalid_name: "op_data_invalid_name",
  bump_sequence_success: "op_success",
  bump_sequence_bad_seq: "op_bad_seq",
  path_payment_strict_send_success: "op_success",
  path_payment_strict_send_malformed: "op_malformed",
  path_payment_strict_send_underfunded: "op_underfunded",
  path_payment_strict_send_src_no_trust: "op_src_no_trust",
  path_payment_strict_send_no_destination: "op_no_destination",
  path_payment_strict_send_no_trust: "op_no_trust",
  path_payment_strict_send_line_full: "op_line_full",
  path_payment_strict_send_no_issuer: "op_no_issuer",
  path_payment_strict_send_too_few_offers: "op_too_few_offers",
  path_payment_strict_send_offer_cross_self: "op_cross_self",
  path_payment_strict_send_under_destmin: "op_under_dest_min",
};

const horizonOpCode = (code: string): string => HORIZON_OP_CODES[code] ?? code;

/** Horizon path-payment names a test may script (op_too_few_offers) → the XDR name. */
const PATH_PAYMENT_CODES = new Map(
  Object.entries(HORIZON_OP_CODES)
    .filter(([k, v]) => k.startsWith("path_payment_strict_send_") && v !== "op_success")
    .map(([k, v]) => [v, k]),
);

interface OpResult {
  ok: boolean;
  /** XDR result name, e.g. "payment_underfunded". */
  code: string;
  returnValue?: xdr.ScVal;
}

const ok = (code: string, returnValue?: xdr.ScVal): OpResult => (returnValue ? { ok: true, code, returnValue } : { ok: true, code });
const failed = (code: string): OpResult => ({ ok: false, code });

// ---------------------------------------------------------------------------
// Test hooks
// ---------------------------------------------------------------------------

/** A balance change an invoke handler applies: SAC ids move classic balances, other ids SEP-41 balances. */
export interface TokenMovement {
  token: string;
  /** Debited holder (G… or C…); omit for a mint. */
  from?: string | null;
  /** Credited holder; omit for a burn. */
  to?: string | null;
  amount: AmountLike;
}

export interface InvokeOutcome {
  returnValue?: xdr.ScVal;
  /** Applied in order; one that cannot be applied (missing trustline, insufficient balance) traps the call. */
  transfers?: TokenMovement[];
  /** Fails the operation with this code, e.g. "invoke_host_function_trapped". */
  fail?: string;
}

export type InvokeHandler = (args: xdr.ScVal[], tx: Transaction) => InvokeOutcome | undefined | void;

export interface PathPaymentRequest {
  source: string;
  destination: string;
  sendAsset: Asset;
  sendAmount: bigint;
  destAsset: Asset;
  destMin: bigint;
  path: Asset[];
  tx: Transaction;
}

export interface PathPaymentOutcome {
  /** What the destination receives (default destMin). */
  destAmount?: AmountLike;
  /** Horizon or XDR code, e.g. "op_too_few_offers". */
  fail?: string;
}

export type PathPaymentHandler = (req: PathPaymentRequest) => PathPaymentOutcome | undefined | void;

export interface ScriptedFailure {
  resultCode: string;
  operationCodes?: string[];
  /** Default: true unless resultCode is one the network applies (tx_failed, …). */
  rejected?: boolean;
}

type Scripted = { kind: "fail"; spec: ScriptedFailure } | { kind: "timeout"; applied: boolean } | { kind: "stall"; forward: boolean; mark: (hash: string) => void };

export interface FakeSubmission {
  /** Lower-case hex (the fee-bump hash for a fee bump). */
  hash: string;
  xdr: string;
  result: SubmitResult;
  /** clock.now() at submission. */
  at: number;
}

export type StrictSendPathQuery = Omit<StrictSendQuery, "horizonUrl" | "fetch">;

// ---------------------------------------------------------------------------
// Envelopes
// ---------------------------------------------------------------------------

interface Envelope {
  feeBump: FeeBumpTransaction | null;
  inner: Transaction;
  hash: string;
  soroban: boolean;
  via: "rpc" | "horizon";
}

const SOROBAN_OPS = new Set(["invokeHostFunction", "extendFootprintTtl", "restoreFootprint"]);

/** Same routing rule as submitTransaction: exactly one Soroban operation goes to RPC. */
function isSorobanTx(tx: Transaction): boolean {
  const op = tx.operations[0];
  return tx.operations.length === 1 && op !== undefined && SOROBAN_OPS.has(op.type);
}

function envelopeOf(parsed: Transaction | FeeBumpTransaction): Envelope {
  const feeBump = parsed instanceof FeeBumpTransaction ? parsed : null;
  const inner = feeBump ? feeBump.innerTransaction : (parsed as Transaction);
  const soroban = isSorobanTx(inner);
  return { feeBump, inner, hash: Buffer.from(parsed.hash()).toString("hex"), soroban, via: soroban ? "rpc" : "horizon" };
}

function sorobanDataOf(tx: Transaction): xdr.SorobanTransactionData | null {
  const ext = tx.tx.ext;
  return ext.type === "sorobanData" ? ext.sorobanData : null;
}

const resourceFeeOf = (tx: Transaction): bigint => {
  const data = sorobanDataOf(tx);
  return data ? BigInt(data.resourceFee.toString()) : 0n;
};

/**
 * What the fee source pays: the declared inclusion fee capped at the base fee per operation (no
 * surge pricing on a fake), plus the Soroban resource fee. A fee bump counts one extra operation.
 */
function chargedFee(env: Envelope): bigint {
  const resource = resourceFeeOf(env.inner);
  const ops = BigInt(env.inner.operations.length) + (env.feeBump ? 1n : 0n);
  const declared = BigInt(env.feeBump ? env.feeBump.fee : env.inner.fee) - resource;
  return minBig(declared, BASE_FEE * ops) + resource;
}

/** The transaction source and every operation source (G…, muxed accounts reduced to their base). */
function neededSigners(tx: Transaction): string[] {
  const out = new Set<string>([extractBaseAddress(tx.source)]);
  for (const op of tx.operations) if (op.source) out.add(extractBaseAddress(op.source));
  return [...out];
}

function verifies(account: string, payload: Uint8Array, signature: Uint8Array): boolean {
  try {
    return Keypair.fromPublicKey(account).verify(Buffer.from(payload), Buffer.from(signature));
  } catch {
    return false;
  }
}

function signs(d: xdr.DecoratedSignature, account: string, txHash: Uint8Array): boolean {
  const hint = Keypair.fromPublicKey(account).signatureHint();
  return Buffer.from(d.hint.value).equals(Buffer.from(hint)) && verifies(account, txHash, d.signature.value);
}

const hasSignature = (sigs: readonly xdr.DecoratedSignature[], account: string, txHash: Uint8Array): boolean => sigs.some((d) => signs(d, account, txHash));

/** A signature no needed signer made: the network refuses it (tx_bad_auth_extra). */
const hasUnusedSignature = (sigs: readonly xdr.DecoratedSignature[], needed: string[], txHash: Uint8Array): boolean =>
  sigs.some((d) => !needed.some((account) => signs(d, account, txHash)));

/** The single contract call of a Soroban transaction, or null. */
function contractCallOf(tx: Transaction): { contract: string; fn: string; args: xdr.ScVal[] } | null {
  if (tx.operations.length !== 1) return null;
  const op = tx.operations[0];
  if (op?.type !== "invokeHostFunction") return null;
  return invocationOf(op.func);
}

function invocationOf(func: xdr.HostFunction): { contract: string; fn: string; args: xdr.ScVal[] } | null {
  if (func.type !== "hostFunctionTypeInvokeContract") return null;
  const call = func.invokeContract;
  return { contract: Address.fromScAddress(call.contractAddress).toString(), fn: call.functionName.toString(), args: [...call.args] };
}

/** An address-credential signature ScVal ([{public_key, signature}]) that verifies for `account` over `payload`. */
function authSignedBy(signature: xdr.ScVal, account: string, payload: Uint8Array): boolean {
  let native: unknown;
  try {
    native = scValToNative(signature);
  } catch {
    return false;
  }
  if (!Array.isArray(native)) return false;
  const key = Keypair.fromPublicKey(account).rawPublicKey();
  return native.some((s: unknown) => {
    const pk = (s as { public_key?: unknown } | null)?.public_key;
    const sig = (s as { signature?: unknown } | null)?.signature;
    return pk instanceof Uint8Array && sig instanceof Uint8Array && Buffer.from(pk).equals(Buffer.from(key)) && verifies(account, payload, sig);
  });
}

function copyResult(r: SubmitResult): SubmitResult {
  return { ...r, ...(r.operationCodes ? { operationCodes: [...r.operationCodes] } : {}) };
}

// ---------------------------------------------------------------------------
// FakeChain
// ---------------------------------------------------------------------------

export interface FakeChainOptions {
  clock: Clock;
  /** Ledger sequence at the clock time of construction (default 1,000,000). */
  startLedger?: number;
}

/**
 * An x402 settlement the chain holds (settleX402): the SAC transfer event a facilitator's transaction
 * emitted, and the auth nonce its owner entry carries.
 */
export interface FakeX402Settlement {
  asset: string;
  from: string;
  to: string;
  amount: string;
  /** Base-10 int64. */
  nonce: string;
  ledger: number;
  hash: string;
  successful: boolean;
}

interface OpContext {
  state: LedgerState;
  tx: Transaction;
  txSource: string;
  ledger: number;
  closeTime: number;
}

type Verdict = { ok: true; fee: bigint; feeSource: string } | { ok: false; code: string };

interface Processed {
  submit: SubmitResult;
  /** What lookup() returns afterwards; null when the envelope never reached a ledger. */
  lookup: SubmitResult | null;
}

export class FakeChain implements StellarGateway {
  /** Every submit() call in order, scripted outcomes included. */
  readonly submissions: FakeSubmission[] = [];
  /** Every simulate() call in order. */
  readonly simulations: { tx: Transaction; response: rpc.Api.SimulateTransactionResponse }[] = [];
  /** Every strictSendPaths() query in order. */
  readonly pathQueries: StrictSendPathQuery[] = [];
  /** Every findAuthorizedTransfer() query in order. */
  readonly transferQueries: AuthorizedTransferQuery[] = [];
  /** x402 settlements on the chain (settleX402), in order. */
  readonly x402Settlements: FakeX402Settlement[] = [];

  private readonly clock: Clock;
  private readonly startLedger: number;
  private readonly t0: number;
  private state: LedgerState = emptyState();
  /** SAC id → asset, for every asset the chain has seen. */
  private readonly sacs = new Map<string, Asset>();
  private readonly specs = new Map<string, contract.Spec>();
  private readonly results = new Map<string, SubmitResult>();
  private readonly simulateHandlers: SimulateHandler[] = [];
  private readonly invokeHandlers: { contract: string; fn: string; handler: InvokeHandler }[] = [];
  private readonly pathHandlers: PathPaymentHandler[] = [];
  private readonly scripted: Scripted[] = [];
  private paths: StrictSendPath[] | ((query: StrictSendPathQuery) => StrictSendPath[]) = [];
  /** The oldest ledger RPC still serves events and transactions for. */
  private oldestLedger = 1;
  /** While set, findAuthorizedTransfer() answers unavailable with this reason (RPC down). */
  private transferLookupFailure: string | null = null;

  constructor(opts: FakeChainOptions) {
    const start = opts.startLedger ?? DEFAULT_START_LEDGER;
    if (!Number.isSafeInteger(start) || start < 1 || start > 0xffffffff) throw new Error(`FakeChain: startLedger must be a uint32 ledger, got ${start}`);
    this.clock = opts.clock;
    this.startLedger = start;
    this.t0 = opts.clock.now();
    this.knowAsset(Asset.native());
    this.knowAsset(TESTNET_USDC);
    // Circle's issuer exists on testnet, so a changeTrust to USDC passes the issuer check.
    this.state.accounts.set(USDC.issuer, this.newAccount(FRIENDBOT_STROOPS));
  }

  // ── Ledger and accounts (setup) ─────────────────────────────────────────

  /** The ledger the clock is in: startLedger + one per 5 s since construction; close time = now in seconds. */
  currentLedger(): { sequence: number; closeTime: number } {
    const now = this.clock.now();
    const sequence = Math.max(1, this.startLedger + Math.floor((now - this.t0) / LEDGER_MS));
    return { sequence, closeTime: Math.floor(now / 1000) };
  }

  /** Creates the account (sequence = current ledger << 32, like the network) with `xlmStroops` (default 10,000 XLM). */
  fund(address: string, xlmStroops: AmountLike = FRIENDBOT_STROOPS): void {
    setupAccountId(address);
    if (this.state.accounts.has(address)) throw new Error(`FakeChain: ${address} already exists; use setXlm() to change its balance`);
    this.state.accounts.set(address, this.newAccount(setupAmount(xlmStroops, "xlmStroops")));
  }

  setXlm(address: string, stroops: AmountLike): void {
    this.requireAccount(address).balance = setupAmount(stroops, "stroops");
  }

  /** Creates or updates a trustline ("USDC" = Circle testnet USDC). Unset balance/limit keep their value (new: 0 and the maximum). */
  setTrustline(address: string, asset: Asset | "USDC", opts: { balance?: AmountLike; limit?: AmountLike } = {}): void {
    const account = this.requireAccount(address);
    const line = toAsset(asset);
    if (line.isNative()) throw new Error("FakeChain: XLM needs no trustline; use setXlm()");
    const existing = account.trustlines.get(sacAssetName(line));
    const balance = opts.balance === undefined ? (existing?.balance ?? 0n) : setupAmount(opts.balance, "balance");
    const limit = opts.limit === undefined ? (existing?.limit ?? INT64_MAX) : setupAmount(opts.limit, "limit");
    if (balance > limit) throw new Error(`FakeChain: trustline balance ${balance} exceeds its limit ${limit}`);
    account.trustlines.set(sacAssetName(line), { asset: line, balance, limit });
    this.knowAsset(line);
  }

  removeTrustline(address: string, asset: Asset | "USDC"): void {
    this.requireAccount(address).trustlines.delete(sacAssetName(toAsset(asset)));
  }

  /** Declares a SEP-41 token (not a SAC). setTokenBalance registers one with 7 decimals on first use. */
  registerToken(contractId: string, opts: { decimals?: number; symbol?: string } = {}): void {
    setupContractId(contractId);
    if (this.sacs.has(contractId)) throw new Error(`FakeChain: ${contractId} is a Stellar Asset Contract; its balances are classic balances`);
    const token = this.state.tokens.get(contractId);
    if (token) {
      if (opts.decimals !== undefined) token.decimals = opts.decimals;
      if (opts.symbol !== undefined) token.symbol = opts.symbol;
      return;
    }
    this.state.tokens.set(contractId, { decimals: opts.decimals ?? 7, symbol: opts.symbol, balances: new Map() });
  }

  /** Sets a SEP-41 balance, or a contract holder's SAC balance. A G… holder's SAC balance is a classic balance (setXlm/setTrustline). */
  setTokenBalance(contractId: string, address: string, amount: AmountLike): void {
    setupContractId(contractId);
    setupHolder(address);
    const value = setupAmount(amount, "amount", I128_MAX);
    if (this.sacs.has(contractId)) {
      if (!StrKey.isValidContract(address)) throw new Error("FakeChain: an account's SAC balance is its classic balance; use setXlm() or setTrustline()");
      this.sacHolding(this.state, contractId).set(address, value);
      return;
    }
    if (!this.state.tokens.has(contractId)) this.registerToken(contractId);
    this.state.tokens.get(contractId)!.balances.set(address, value);
  }

  /** Sets (string: UTF-8, like the SDK's manageData) or deletes (null) a data entry. */
  setData(address: string, name: string, value: Buffer | string | null): void {
    const account = this.requireAccount(address);
    const nameBytes = Buffer.byteLength(name, "utf8");
    if (nameBytes === 0 || nameBytes > 64) throw new Error("FakeChain: data entry names are 1-64 bytes");
    if (value === null) {
      account.data.delete(name);
      return;
    }
    const bytes = typeof value === "string" ? Buffer.from(value, "utf8") : Buffer.from(value);
    if (bytes.length > 64) throw new Error("FakeChain: data entry values are at most 64 bytes");
    account.data.set(name, bytes);
  }

  data(address: string, name: string): Buffer | null {
    const value = this.state.accounts.get(address)?.data.get(name);
    return value ? Buffer.from(value) : null;
  }

  /** Native balance in stroops; null when the account does not exist. */
  xlmOf(address: string): bigint | null {
    return this.state.accounts.get(address)?.balance ?? null;
  }

  trustlineOf(address: string, asset: Asset | "USDC"): { balance: bigint; limit: bigint } | null {
    const t = this.state.accounts.get(address)?.trustlines.get(sacAssetName(toAsset(asset)));
    return t ? { balance: t.balance, limit: t.limit } : null;
  }

  /** Balance of `holder` in a SEP-41 token or SAC (0 when absent). */
  tokenBalanceOf(contractId: string, holder: string): bigint {
    const asset = this.sacs.get(contractId);
    if (asset) return this.sacBalance(this.state, asset, contractId, holder) ?? 0n;
    return this.state.tokens.get(contractId)?.balances.get(holder) ?? 0n;
  }

  sequenceOf(address: string): bigint | null {
    return this.state.accounts.get(address)?.seq ?? null;
  }

  // ── Test hooks ──────────────────────────────────────────────────────────

  /** Consulted before the defaults, newest first; return undefined to pass. Returns the unregister function. */
  onSimulate(fn: SimulateHandler): () => void {
    this.simulateHandlers.push(fn);
    return () => removeItem(this.simulateHandlers, fn);
  }

  /** Answers simulations of contractId.fn (the transaction's single invokeHostFunction) with `reply` or reply(args, tx). */
  simulateCall(contractId: string, fn: string, reply: SimulationReply | ((args: xdr.ScVal[], tx: Transaction) => SimulationReply | undefined)): () => void {
    return this.onSimulate((tx) => {
      const call = contractCallOf(tx);
      if (!call || call.contract !== contractId || call.fn !== fn) return undefined;
      return typeof reply === "function" ? reply(call.args, tx) : reply;
    });
  }

  /** Runs when a submitted transaction invokes contractId.fn; the newest handler for the pair wins. */
  onInvoke(contractId: string, fn: string, handler: InvokeHandler): () => void {
    const entry = { contract: contractId, fn, handler };
    this.invokeHandlers.push(entry);
    return () => removeItem(this.invokeHandlers, entry);
  }

  /** Decides what a pathPaymentStrictSend delivers (default destMin), newest first. */
  onPathPayment(handler: PathPaymentHandler): () => void {
    this.pathHandlers.push(handler);
    return () => removeItem(this.pathHandlers, handler);
  }

  registerContractSpec(contractId: string, spec: contract.Spec): void {
    setupContractId(contractId);
    this.specs.set(contractId, spec);
  }

  setStrictSendPaths(paths: StrictSendPath[] | ((query: StrictSendPathQuery) => StrictSendPath[])): void {
    this.paths = paths;
  }

  /** The next submit() fails with these codes (after parsing). An applied code (tx_failed) still charges the fee and consumes the sequence. */
  failNext(spec: ScriptedFailure): void {
    this.scripted.push({ kind: "fail", spec });
  }

  /** The next submit() returns status "unknown". applied: true still applies it, so a later lookup() finds the outcome. */
  timeoutNext(opts: { applied: boolean }): void {
    this.scripted.push({ kind: "timeout", applied: opts.applied });
  }

  /**
   * The next submit() never answers, as if the process died mid-submit (a restart test then builds a
   * fresh service and reconciles). forward: whether the envelope still reached the network, so a later
   * lookup() finds its outcome. Resolves with the envelope's hash once that submit() was called.
   */
  stallNext(opts: { forward: boolean }): Promise<string> {
    return new Promise((resolve) => {
      this.scripted.push({ kind: "stall", forward: opts.forward, mark: resolve });
    });
  }

  // ── x402 settlements (setup) ────────────────────────────────────────────

  /**
   * A facilitator settled an x402 payment (plan 5.4): a transaction (`hash`, default derived) in
   * `ledger` (default the current one) emitting the SAC transfer event of `asset` (default Circle
   * USDC) from → to of `amount`, with `from`'s auth entry carrying `nonce`; successful false for one
   * that failed. Balances do not move. Returns the transaction hash.
   */
  settleX402(s: { from: string; to: string; amount: AmountLike; nonce: bigint | string; asset?: string; ledger?: number; hash?: string; successful?: boolean }): string {
    setupAccountId(s.from);
    setupHolder(s.to);
    const asset = s.asset ?? sacContractId("USDC");
    setupContractId(asset);
    const ledger = s.ledger ?? this.currentLedger().sequence;
    const nonce = BigInt(s.nonce).toString();
    const txHash = (s.hash ?? Buffer.from(hash(Buffer.from(`x402:${this.x402Settlements.length}:${s.from}:${s.to}:${nonce}:${ledger}`))).toString("hex")).toLowerCase();
    this.x402Settlements.push({ asset, from: s.from, to: s.to, amount: setupAmount(s.amount, "amount", I128_MAX).toString(), nonce, ledger, hash: txHash, successful: s.successful ?? true });
    return txHash;
  }

  /** RPC keeps events and transactions from `ledger` on (default: from ledger 1): an older window is unavailable. */
  setOldestLedger(ledger: number): void {
    this.oldestLedger = ledger;
  }

  /** findAuthorizedTransfer() answers unavailable with `reason`, as with RPC down, until called with null. */
  failTransferLookups(reason: string | null): void {
    this.transferLookupFailure = reason;
  }

  // ── StellarGateway ──────────────────────────────────────────────────────

  async latestLedger(): Promise<{ sequence: number; closeTime: number }> {
    return this.currentLedger();
  }

  async accountSequence(address: string): Promise<string> {
    assertAccountId(address, "address");
    const account = this.state.accounts.get(address);
    if (!account) throw new PeraError("account_not_found", `account ${address} does not exist on testnet`, { details: { address } });
    return account.seq.toString();
  }

  async accountExists(address: string): Promise<boolean> {
    assertAccountId(address, "address");
    return this.state.accounts.has(address);
  }

  async friendbot(address: string): Promise<void> {
    assertAccountId(address, "address");
    if (!this.state.accounts.has(address)) this.state.accounts.set(address, this.newAccount(FRIENDBOT_STROOPS));
  }

  async balances(address: string, opts: { tokens?: string[] } = {}): Promise<Balances> {
    assertAccountId(address, "address");
    const tokens = opts.tokens ?? [];
    tokens.forEach((t, i) => assertContractId(t, `tokens[${i}]`));
    const account = this.state.accounts.get(address);
    const classic: ClassicBalance[] = [];
    if (account) {
      classic.push({ asset: XLM_SAC, code: "XLM", issuer: null, amount: account.balance.toString() });
      for (const t of account.trustlines.values()) {
        classic.push({ asset: sacContractId(t.asset), code: t.asset.getCode(), issuer: t.asset.getIssuer() ?? null, amount: t.balance.toString(), limit: t.limit.toString() });
      }
    }
    return {
      address,
      exists: account !== undefined,
      xlm: account ? account.balance.toString() : "0",
      classic,
      tokens: tokens.map((t) => this.readTokenBalance(t, address)),
    };
  }

  async grantRecordHex(owner: string): Promise<string | null> {
    assertAccountId(owner, "address");
    return parseGrantRecordValue(this.state.accounts.get(owner)?.data.get(GRANT_DATA_NAME) ?? null);
  }

  async simulate(input: Transaction | FeeBumpTransaction): Promise<rpc.Api.SimulateTransactionResponse> {
    const tx = input instanceof FeeBumpTransaction ? input.innerTransaction : input;
    const response = this.simulateNow(tx);
    this.simulations.push({ tx, response });
    return response;
  }

  async submit(signedXdr: string): Promise<SubmitResult> {
    const env = envelopeOf(parseTxEnvelope(signedXdr));
    const next = this.scripted.shift();
    if (next?.kind === "stall") {
      if (next.forward) {
        const reached = this.process(env);
        if (reached.lookup) this.results.set(env.hash, reached.lookup);
        this.submissions.push({ hash: env.hash, xdr: signedXdr, result: copyResult(reached.submit), at: this.clock.now() });
      }
      next.mark(env.hash);
      return new Promise<SubmitResult>(() => {});
    }
    const outcome = next?.kind === "fail" ? this.scriptedFailure(env, next.spec) : next?.kind === "timeout" ? this.scriptedTimeout(env, next.applied) : this.process(env);
    if (outcome.lookup) this.results.set(env.hash, outcome.lookup);
    this.submissions.push({ hash: env.hash, xdr: signedXdr, result: copyResult(outcome.submit), at: this.clock.now() });
    return copyResult(outcome.submit);
  }

  async lookup(hashHex: string): Promise<SubmitResult> {
    if (typeof hashHex !== "string" || !/^[0-9a-fA-F]{64}$/.test(hashHex)) {
      throw new PeraError("invalid_hash", "expected a transaction hash: 64 hex characters");
    }
    const hashLower = hashHex.toLowerCase();
    const found = this.results.get(hashLower);
    return found ? copyResult(found) : { status: "unknown", hash: hashLower };
  }

  /** The same answers as @pera/stellar findAuthorizedTransfer, over the settlements settleX402 put on the chain. */
  async findAuthorizedTransfer(query: AuthorizedTransferQuery): Promise<AuthorizedTransferResult> {
    this.transferQueries.push({ ...query });
    if (this.transferLookupFailure !== null) return { status: "unavailable", reason: this.transferLookupFailure };
    if (query.startLedger > query.endLedger) throw new PeraError("invalid_ledger", "startLedger must not be after endLedger", { details: { field: "startLedger" } });
    if (this.oldestLedger > query.startLedger) {
      return { status: "unavailable", reason: `ledger ${query.startLedger} is older than the oldest ledger RPC keeps (${this.oldestLedger})` };
    }
    const latestLedger = this.currentLedger().sequence;
    const last = Math.min(query.endLedger, latestLedger);
    const matches = this.x402Settlements.filter(
      (s) =>
        s.asset === query.asset &&
        s.from === query.from &&
        s.to === query.to &&
        s.amount === query.amount &&
        s.nonce === BigInt(query.nonce).toString() &&
        s.ledger >= query.startLedger &&
        s.ledger <= last,
    );
    const landed = matches.find((s) => s.successful);
    if (landed) return { status: "found", txHash: landed.hash, ledger: landed.ledger, successful: true, latestLedger };
    if (latestLedger <= query.endLedger) return { status: "not_yet", latestLedger };
    const failed = matches[0];
    return failed ? { status: "found", txHash: failed.hash, ledger: failed.ledger, successful: false, latestLedger } : { status: "absent", latestLedger };
  }

  async contractSpec(contractId: string): Promise<contract.Spec> {
    assertContractId(contractId, "contractId");
    const spec = this.specs.get(contractId);
    if (!spec) {
      throw new PeraError("contract_spec_unavailable", `cannot load the spec of ${contractId}: no such contract on the fake chain (registerContractSpec)`, {
        details: { contractId },
      });
    }
    return spec;
  }

  async strictSendPaths(query: StrictSendPathQuery): Promise<StrictSendPath[]> {
    // The same input errors as @pera/swap findStrictSendPaths.
    const raw = query.sourceAmount;
    const amount = typeof raw === "bigint" ? raw : typeof raw === "string" && /^(0|[1-9][0-9]{0,38})$/.test(raw) ? BigInt(raw) : null;
    if (amount === null || amount < 0n) {
      throw new PeraError("swap_invalid_amount", "sourceAmount must be a non-negative integer amount in stroops", { details: { field: "sourceAmount" } });
    }
    if (amount === 0n) throw new PeraError("swap_invalid_amount", "sourceAmount must be positive");
    if (query.sourceAsset.equals(query.destAsset)) throw new PeraError("swap_same_asset", "source and destination are the same asset");
    this.pathQueries.push(query);
    const paths = typeof this.paths === "function" ? this.paths(query) : this.paths;
    return paths.map((p) => ({ ...p, path: [...p.path] }));
  }

  // ── Internals: state ────────────────────────────────────────────────────

  private newAccount(balance: bigint): AccountEntry {
    const { sequence, closeTime } = this.currentLedger();
    return { balance, seq: BigInt(sequence) << 32n, seqLedger: sequence, seqTime: closeTime, trustlines: new Map(), data: new Map() };
  }

  private requireAccount(address: string): AccountEntry {
    setupAccountId(address);
    const account = this.state.accounts.get(address);
    if (!account) throw new Error(`FakeChain: ${address} does not exist; fund() it first`);
    return account;
  }

  private knowAsset(asset: Asset): void {
    this.sacs.set(sacContractId(asset), asset);
  }

  private sacHolding(state: LedgerState, sac: string): Map<string, bigint> {
    let m = state.sacHoldings.get(sac);
    if (!m) {
      m = new Map();
      state.sacHoldings.set(sac, m);
    }
    return m;
  }

  /** A holder's SAC balance; null where the SAC's balance() would fail (missing account or trustline). */
  private sacBalance(state: LedgerState, asset: Asset, sac: string, holder: string): bigint | null {
    if (StrKey.isValidContract(holder)) return state.sacHoldings.get(sac)?.get(holder) ?? 0n;
    const account = state.accounts.get(holder);
    if (!account) return null;
    if (asset.isNative()) return account.balance;
    if (asset.getIssuer() === holder) return INT64_MAX;
    return account.trustlines.get(sacAssetName(asset))?.balance ?? null;
  }

  private readTokenBalance(contractId: string, holder: string): TokenBalance {
    const asset = this.sacs.get(contractId);
    if (asset) {
      const amount = this.sacBalance(this.state, asset, contractId, holder);
      if (amount === null) {
        // Approximation of the SAC's failure text: the account or its trustline is missing.
        const why = this.state.accounts.has(holder) ? "simulation failed with contract error #13: HostError: Error(Contract, #13)" : "simulation failed: HostError: Error(Storage, MissingValue)";
        return { contract: contractId, amount: null, error: why };
      }
      return { contract: contractId, amount: amount.toString(), decimals: 7, symbol: asset.isNative() ? "native" : asset.getCode() };
    }
    const token = this.state.tokens.get(contractId);
    if (!token) return { contract: contractId, amount: null, error: "simulation failed: HostError: Error(Storage, MissingValue)" };
    return {
      contract: contractId,
      amount: (token.balances.get(holder) ?? 0n).toString(),
      ...(token.decimals === undefined ? {} : { decimals: token.decimals }),
      ...(token.symbol === undefined ? {} : { symbol: token.symbol }),
    };
  }

  // ── Internals: simulation ───────────────────────────────────────────────

  private simulateNow(tx: Transaction): rpc.Api.SimulateTransactionResponse {
    const latestLedger = this.currentLedger().sequence;
    for (let i = this.simulateHandlers.length - 1; i >= 0; i--) {
      const reply = this.simulateHandlers[i]!(tx);
      if (reply !== undefined) return isParsedSimulation(reply) ? reply : buildSimulation(reply, latestLedger);
    }
    // What the RPC answers for envelopes it cannot simulate.
    if (tx.operations.length !== 1) return buildSimulation({ error: "Transaction contains more than one operation" }, latestLedger);
    const op = tx.operations[0]!;
    if (!SOROBAN_OPS.has(op.type)) {
      const xdrType = tx.tx.operations[0]!.body.type;
      return buildSimulation({ error: `Transaction contains unsupported operation type: OperationType${xdrType.charAt(0).toUpperCase()}${xdrType.slice(1)}` }, latestLedger);
    }
    const call = contractCallOf(tx);
    return buildSimulation({ readOnly: call ? [instanceKey(call.contract)] : [] }, latestLedger);
  }

  // ── Internals: submission ───────────────────────────────────────────────

  private process(env: Envelope): Processed {
    const verdict = this.validate(env);
    if (!verdict.ok) return { submit: { status: "failed", hash: env.hash, resultCode: verdict.code, rejected: true, via: env.via }, lookup: null };
    const applied = this.apply(env, verdict);
    const ledger = this.currentLedger().sequence;
    if (applied.ok) {
      const returnValue = env.soroban ? (applied.returnValue ?? xdr.ScVal.scvVoid()) : undefined;
      const lookup: SubmitResult = { status: "success", hash: env.hash, ledger, ...(returnValue ? { returnValue } : {}) };
      return { submit: { ...lookup, via: env.via }, lookup };
    }
    const lookup: SubmitResult = { status: "failed", hash: env.hash, ledger, resultCode: "tx_failed", operationCodes: applied.codes, rejected: false };
    const submit: SubmitResult =
      env.via === "rpc"
        ? { ...lookup, via: "rpc" }
        : // Horizon answers an applied failure with a 400 that carries no ledger.
          { status: "failed", hash: env.hash, resultCode: "tx_failed", operationCodes: applied.codes.map(horizonOpCode), rejected: false, via: "horizon" };
    return { submit, lookup };
  }

  /** stellar-core's checks, in its order (Soroban shape, bounds, fee, account, sequence, age/gap, signatures, balance). */
  private validate(env: Envelope): Verdict {
    if (!env.feeBump) {
      const code = this.validateTx(env.inner, true, chargedFee(env));
      return code ? { ok: false, code } : { ok: true, fee: chargedFee(env), feeSource: extractBaseAddress(env.inner.source) };
    }
    const fb = env.feeBump;
    const inclusion = BigInt(fb.fee) - resourceFeeOf(env.inner);
    if (inclusion < BASE_FEE * (BigInt(env.inner.operations.length) + 1n)) return { ok: false, code: "tx_insufficient_fee" };
    const feeSource = extractBaseAddress(fb.feeSource);
    const payer = this.state.accounts.get(feeSource);
    if (!payer) return { ok: false, code: "tx_no_source_account" };
    const outerHash = fb.hash();
    if (!hasSignature(fb.signatures, feeSource, outerHash)) return { ok: false, code: "tx_bad_auth" };
    const fee = chargedFee(env);
    if (available(payer) < fee) return { ok: false, code: "tx_insufficient_balance" };
    if (hasUnusedSignature(fb.signatures, [feeSource], outerHash)) return { ok: false, code: "tx_bad_auth_extra" };
    // The inner transaction is checked without its own fee (the fee source pays).
    const code = this.validateTx(env.inner, false, 0n);
    return code ? { ok: false, code } : { ok: true, fee, feeSource };
  }

  private validateTx(tx: Transaction, chargeFee: boolean, fee: bigint): string | null {
    const { sequence: ledger, closeTime } = this.currentLedger();
    const ops = tx.operations;
    if (ops.length === 0) return "tx_missing_operation";
    const sorobanOps = ops.filter((op) => SOROBAN_OPS.has(op.type)).length;
    const data = sorobanDataOf(tx);
    if ((sorobanOps > 0 && (ops.length !== 1 || data === null)) || (sorobanOps === 0 && data !== null)) return "tx_malformed";

    const pre = txPreconditions(tx);
    if (pre.timeBounds) {
      const min = BigInt(pre.timeBounds.minTime);
      const max = BigInt(pre.timeBounds.maxTime);
      if (min > 0n && BigInt(closeTime) < min) return "tx_too_early";
      if (max > 0n && BigInt(closeTime) > max) return "tx_too_late";
    }
    if (pre.ledgerBounds) {
      if (pre.ledgerBounds.minLedger > ledger) return "tx_too_early";
      if (pre.ledgerBounds.maxLedger !== 0 && pre.ledgerBounds.maxLedger <= ledger) return "tx_too_late";
    }
    if (chargeFee && BigInt(tx.fee) - resourceFeeOf(tx) < BASE_FEE * BigInt(ops.length)) return "tx_insufficient_fee";

    const account = this.state.accounts.get(extractBaseAddress(tx.source));
    if (!account) return "tx_no_source_account";
    const txSeq = BigInt(tx.sequence);
    const badSeq = pre.minSeqNum !== null ? account.seq < BigInt(pre.minSeqNum) || account.seq >= txSeq : account.seq + 1n !== txSeq;
    if (badSeq) return "tx_bad_seq";
    if (BigInt(closeTime - account.seqTime) < BigInt(pre.minSeqAge) || ledger - account.seqLedger < pre.minSeqLedgerGap) return "tx_bad_minseq_age_or_gap";

    // Extra signers are not modelled: such a transaction can never collect what it needs here.
    if (pre.extraSigners > 0) return "tx_bad_auth";
    const txHash = tx.hash();
    const needed = neededSigners(tx);
    if (needed.some((a) => !hasSignature(tx.signatures, a, txHash))) return "tx_bad_auth";
    if (chargeFee && available(account) < fee) return "tx_insufficient_balance";
    if (hasUnusedSignature(tx.signatures, needed, txHash)) return "tx_bad_auth_extra";
    return null;
  }

  /**
   * Charges the fee and consumes the sequence, then applies every operation on a copy. Any failed
   * operation discards all operation effects (the fee and sequence stay spent), like the network.
   */
  private apply(env: Envelope, verdict: { fee: bigint; feeSource: string }): { ok: boolean; codes: string[]; returnValue?: xdr.ScVal } {
    const { sequence: ledger, closeTime } = this.currentLedger();
    const base = cloneState(this.state);
    this.chargeAndConsume(base, env, verdict.fee, verdict.feeSource, ledger, closeTime);
    const draft = cloneState(base);
    const ctx: OpContext = { state: draft, tx: env.inner, txSource: extractBaseAddress(env.inner.source), ledger, closeTime };
    const codes: string[] = [];
    let allOk = true;
    let returnValue: xdr.ScVal | undefined;
    for (const op of env.inner.operations) {
      const r = this.applyOp(ctx, op);
      codes.push(r.code);
      if (!r.ok) allOk = false;
      if (r.returnValue) returnValue = r.returnValue;
    }
    this.state = allOk ? draft : base;
    return returnValue ? { ok: allOk, codes, returnValue } : { ok: allOk, codes };
  }

  private chargeAndConsume(state: LedgerState, env: Envelope, fee: bigint, feeSource: string, ledger: number, closeTime: number): void {
    const payer = state.accounts.get(feeSource);
    if (payer) payer.balance -= minBig(payer.balance, fee);
    const source = state.accounts.get(extractBaseAddress(env.inner.source));
    if (source) {
      source.seq = BigInt(env.inner.sequence);
      source.seqLedger = ledger;
      source.seqTime = closeTime;
    }
  }

  private scriptedFailure(env: Envelope, spec: ScriptedFailure): Processed {
    const rejected = spec.rejected ?? !APPLIED_CODES.has(spec.resultCode);
    const ops = spec.operationCodes ? { operationCodes: [...spec.operationCodes] } : {};
    if (rejected) return { submit: { status: "failed", hash: env.hash, resultCode: spec.resultCode, ...ops, rejected: true, via: env.via }, lookup: null };
    const { sequence: ledger, closeTime } = this.currentLedger();
    const feeSource = extractBaseAddress(env.feeBump ? env.feeBump.feeSource : env.inner.source);
    this.chargeAndConsume(this.state, env, chargedFee(env), feeSource, ledger, closeTime);
    const lookup: SubmitResult = { status: "failed", hash: env.hash, ledger, resultCode: spec.resultCode, ...ops, rejected: false };
    const submit: SubmitResult =
      env.via === "rpc" ? { ...lookup, via: "rpc" } : { status: "failed", hash: env.hash, resultCode: spec.resultCode, ...ops, rejected: false, via: "horizon" };
    return { submit, lookup };
  }

  private scriptedTimeout(env: Envelope, applied: boolean): Processed {
    const unknown: SubmitResult = { status: "unknown", hash: env.hash, via: env.via };
    if (!applied) return { submit: unknown, lookup: null };
    // It still went through the network's checks: a rejected envelope never lands, so lookup stays unknown.
    return { submit: unknown, lookup: this.process(env).lookup };
  }

  // ── Internals: operations ───────────────────────────────────────────────

  private applyOp(ctx: OpContext, op: Transaction["operations"][number]): OpResult {
    const source = op.source ? extractBaseAddress(op.source) : ctx.txSource;
    if (!ctx.state.accounts.has(source)) return failed("op_no_account");
    switch (op.type) {
      case "createAccount":
        return this.createAccount(ctx, source, extractBaseAddress(op.destination), opAmount(op.startingBalance));
      case "payment":
        return this.payment(ctx, source, extractBaseAddress(op.destination), op.asset, opAmount(op.amount));
      case "changeTrust":
        return this.changeTrust(ctx, source, op.line, opAmount(op.limit));
      case "manageData":
        return this.manageData(ctx, source, op.name, op.value);
      case "bumpSequence":
        return this.bumpSequence(ctx, source, BigInt(op.bumpTo));
      case "pathPaymentStrictSend":
        return this.pathPaymentStrictSend(ctx, {
          source,
          destination: extractBaseAddress(op.destination),
          sendAsset: op.sendAsset,
          sendAmount: opAmount(op.sendAmount),
          destAsset: op.destAsset,
          destMin: opAmount(op.destMin),
          path: [...op.path],
          tx: ctx.tx,
        });
      case "invokeHostFunction":
        return this.invokeHostFunction(ctx, op.func, op.auth ?? []);
      default:
        return failed("op_not_supported");
    }
  }

  private createAccount(ctx: OpContext, source: string, destination: string, amount: bigint): OpResult {
    if (amount < 0n || destination === source) return failed("create_account_malformed");
    if (ctx.state.accounts.has(destination)) return failed("create_account_already_exist");
    if (amount < 2n * BASE_RESERVE_STROOPS) return failed("create_account_low_reserve");
    const funder = ctx.state.accounts.get(source)!;
    if (available(funder) < amount) return failed("create_account_underfunded");
    funder.balance -= amount;
    ctx.state.accounts.set(destination, {
      balance: amount,
      seq: BigInt(ctx.ledger) << 32n,
      seqLedger: ctx.ledger,
      seqTime: ctx.closeTime,
      trustlines: new Map(),
      data: new Map(),
    });
    return ok("create_account_success");
  }

  /** Destination checks first, then the source, as stellar-core's payment (strict receive) does. */
  private payment(ctx: OpContext, source: string, destination: string, asset: Asset, amount: bigint): OpResult {
    if (amount <= 0n) return failed("payment_malformed");
    if (!ctx.state.accounts.has(destination)) return failed("payment_no_destination");
    if (destination === source) return ok("payment_success");
    const credit = this.creditProblem(ctx.state, destination, asset, amount);
    if (credit) return failed(`payment_${credit}`);
    const debit = this.debitProblem(ctx.state, source, asset, amount);
    if (debit === "no_trust") return failed("payment_src_no_trust");
    if (debit) return failed(`payment_${debit}`);
    this.debit(ctx.state, source, asset, amount);
    this.credit(ctx.state, destination, asset, amount);
    if (!asset.isNative()) this.knowAsset(asset);
    return ok("payment_success");
  }

  private changeTrust(ctx: OpContext, source: string, line: Asset | LiquidityPoolAsset, limit: bigint): OpResult {
    if (line instanceof LiquidityPoolAsset) return failed("op_not_supported");
    const issuer = line.getIssuer();
    if (line.isNative() || issuer === undefined || limit < 0n || issuer === source) return failed("change_trust_malformed");
    const account = ctx.state.accounts.get(source)!;
    const key = sacAssetName(line);
    const existing = account.trustlines.get(key);
    if (existing) {
      if (limit === 0n) {
        if (existing.balance > 0n) return failed("change_trust_invalid_limit");
        account.trustlines.delete(key);
        return ok("change_trust_success");
      }
      if (limit < existing.balance) return failed("change_trust_invalid_limit");
      existing.limit = limit;
      return ok("change_trust_success");
    }
    if (limit === 0n) return failed("change_trust_trust_line_missing");
    if (!ctx.state.accounts.has(issuer)) return failed("change_trust_no_issuer");
    if (account.balance < minBalance(account, 1)) return failed("change_trust_low_reserve");
    account.trustlines.set(key, { asset: line, balance: 0n, limit });
    this.knowAsset(line);
    return ok("change_trust_success");
  }

  private manageData(ctx: OpContext, source: string, name: string, value: Uint8Array | undefined): OpResult {
    const nameBytes = Buffer.byteLength(name, "utf8");
    if (nameBytes === 0 || nameBytes > 64) return failed("manage_data_invalid_name");
    const account = ctx.state.accounts.get(source)!;
    if (value === undefined || value === null) {
      if (!account.data.has(name)) return failed("manage_data_name_not_found");
      account.data.delete(name);
      return ok("manage_data_success");
    }
    if (!account.data.has(name) && account.balance < minBalance(account, 1)) return failed("manage_data_low_reserve");
    account.data.set(name, Buffer.from(value));
    return ok("manage_data_success");
  }

  private bumpSequence(ctx: OpContext, source: string, bumpTo: bigint): OpResult {
    if (bumpTo < 0n || bumpTo > INT64_MAX) return failed("bump_sequence_bad_seq");
    const account = ctx.state.accounts.get(source)!;
    if (bumpTo > account.seq) {
      account.seq = bumpTo;
      account.seqLedger = ctx.ledger;
      account.seqTime = ctx.closeTime;
    }
    return ok("bump_sequence_success");
  }

  /** stellar-core's order: destination exists, source can send, offers (handler), destMin, destination can receive. */
  private pathPaymentStrictSend(ctx: OpContext, req: PathPaymentRequest): OpResult {
    const P = "path_payment_strict_send_";
    if (req.sendAmount <= 0n || req.destMin <= 0n) return failed(`${P}malformed`);
    if (!ctx.state.accounts.has(req.destination)) return failed(`${P}no_destination`);
    const debit = this.debitProblem(ctx.state, req.source, req.sendAsset, req.sendAmount);
    if (debit === "no_trust") return failed(`${P}src_no_trust`);
    if (debit) return failed(`${P}${debit}`);
    let decision: PathPaymentOutcome = {};
    for (let i = this.pathHandlers.length - 1; i >= 0; i--) {
      const out = this.pathHandlers[i]!(req);
      if (out) {
        decision = out;
        break;
      }
    }
    if (decision.fail !== undefined) return failed(decision.fail.startsWith(P) ? decision.fail : (PATH_PAYMENT_CODES.get(decision.fail) ?? decision.fail));
    const destAmount = decision.destAmount === undefined ? req.destMin : setupAmount(decision.destAmount, "destAmount");
    if (destAmount < req.destMin) return failed(`${P}under_destmin`);
    const credit = this.creditProblem(ctx.state, req.destination, req.destAsset, destAmount);
    if (credit) return failed(`${P}${credit}`);
    this.debit(ctx.state, req.source, req.sendAsset, req.sendAmount);
    this.credit(ctx.state, req.destination, req.destAsset, destAmount);
    for (const a of [req.sendAsset, req.destAsset]) if (!a.isNative()) this.knowAsset(a);
    return ok(`${P}success`);
  }

  private invokeHostFunction(ctx: OpContext, func: xdr.HostFunction, auth: xdr.SorobanAuthorizationEntry[]): OpResult {
    if (!this.authorized(ctx, auth)) return failed("invoke_host_function_trapped");
    const call = invocationOf(func);
    let outcome: InvokeOutcome = {};
    if (call) {
      const entry = [...this.invokeHandlers].reverse().find((h) => h.contract === call.contract && h.fn === call.fn);
      outcome = entry?.handler(call.args, ctx.tx) ?? {};
    }
    if (outcome.fail !== undefined) return failed(outcome.fail);
    for (const movement of outcome.transfers ?? []) {
      if (!this.moveToken(ctx.state, movement)) return failed("invoke_host_function_trapped");
    }
    return ok("invoke_host_function_success", outcome.returnValue ?? xdr.ScVal.scvVoid());
  }

  /**
   * Address credentials of G… accounts: the account exists, the signature has not expired, the nonce
   * is unused and the signature verifies over the testnet preimage. Source-account credentials are
   * covered by the envelope signature; contract accounts and delegated credentials are not modelled.
   */
  private authorized(ctx: OpContext, entries: xdr.SorobanAuthorizationEntry[]): boolean {
    for (const entry of entries) {
      const c = entry.credentials;
      let creds: xdr.SorobanAddressCredentials;
      if (c.type === "sorobanCredentialsAddress") creds = c.address;
      else if (c.type === "sorobanCredentialsAddressV2") creds = c.addressV2;
      else continue;
      const who = Address.fromScAddress(creds.address).toString();
      if (!StrKey.isValidEd25519PublicKey(who)) continue;
      if (!ctx.state.accounts.has(who)) return false;
      if (creds.signatureExpirationLedger < ctx.ledger) return false;
      const nonce = `${who}:${creds.nonce.toString()}`;
      if (ctx.state.nonces.has(nonce)) return false;
      const payload = hash(buildAuthorizationEntryPreimage(entry, creds.signatureExpirationLedger, NETWORK_PASSPHRASE).toXDR());
      if (!authSignedBy(creds.signature, who, payload)) return false;
      ctx.state.nonces.add(nonce);
    }
    return true;
  }

  private moveToken(state: LedgerState, m: TokenMovement): boolean {
    let amount: bigint;
    try {
      amount = setupAmount(m.amount, "amount", I128_MAX);
    } catch {
      return false;
    }
    const asset = this.sacs.get(m.token);
    if (asset) {
      if (m.from && !this.sacDebit(state, asset, m.token, m.from, amount)) return false;
      if (m.to && !this.sacCredit(state, asset, m.token, m.to, amount)) return false;
      return true;
    }
    const token = state.tokens.get(m.token);
    if (!token) return false;
    if (m.from) {
      const balance = token.balances.get(m.from) ?? 0n;
      if (balance < amount) return false;
      token.balances.set(m.from, balance - amount);
    }
    if (m.to) token.balances.set(m.to, (token.balances.get(m.to) ?? 0n) + amount);
    return true;
  }

  private sacDebit(state: LedgerState, asset: Asset, sac: string, holder: string, amount: bigint): boolean {
    if (StrKey.isValidContract(holder)) {
      const holding = this.sacHolding(state, sac);
      const balance = holding.get(holder) ?? 0n;
      if (balance < amount) return false;
      holding.set(holder, balance - amount);
      return true;
    }
    if (!state.accounts.has(holder) || this.debitProblem(state, holder, asset, amount)) return false;
    this.debit(state, holder, asset, amount);
    return true;
  }

  private sacCredit(state: LedgerState, asset: Asset, sac: string, holder: string, amount: bigint): boolean {
    if (StrKey.isValidContract(holder)) {
      const holding = this.sacHolding(state, sac);
      holding.set(holder, (holding.get(holder) ?? 0n) + amount);
      return true;
    }
    if (this.creditProblem(state, holder, asset, amount)) return false;
    this.credit(state, holder, asset, amount);
    return true;
  }

  /** Why `account` cannot send `amount` (the issuer mints its own asset), or null. */
  private debitProblem(state: LedgerState, account: string, asset: Asset, amount: bigint): "no_trust" | "underfunded" | null {
    const a = state.accounts.get(account)!;
    if (asset.isNative()) return available(a) < amount ? "underfunded" : null;
    if (asset.getIssuer() === account) return null;
    const line = a.trustlines.get(sacAssetName(asset));
    if (!line) return "no_trust";
    return line.balance < amount ? "underfunded" : null;
  }

  /** Why `account` cannot receive `amount` (the issuer burns what it receives), or null. */
  private creditProblem(state: LedgerState, account: string, asset: Asset, amount: bigint): "no_destination" | "no_trust" | "line_full" | null {
    const a = state.accounts.get(account);
    if (!a) return "no_destination";
    if (asset.isNative()) return a.balance + amount > INT64_MAX ? "line_full" : null;
    if (asset.getIssuer() === account) return null;
    const line = a.trustlines.get(sacAssetName(asset));
    if (!line) return "no_trust";
    return line.balance + amount > line.limit ? "line_full" : null;
  }

  private debit(state: LedgerState, account: string, asset: Asset, amount: bigint): void {
    const a = state.accounts.get(account)!;
    if (asset.isNative()) a.balance -= amount;
    else if (asset.getIssuer() !== account) a.trustlines.get(sacAssetName(asset))!.balance -= amount;
  }

  private credit(state: LedgerState, account: string, asset: Asset, amount: bigint): void {
    const a = state.accounts.get(account)!;
    if (asset.isNative()) a.balance += amount;
    else if (asset.getIssuer() !== account) a.trustlines.get(sacAssetName(asset))!.balance += amount;
  }
}

function removeItem<T>(list: T[], item: T): void {
  const i = list.indexOf(item);
  if (i >= 0) list.splice(i, 1);
}
