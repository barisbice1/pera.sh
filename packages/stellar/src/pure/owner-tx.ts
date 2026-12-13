// Transactions the owner signs in the dashboard (plan 5.6) and the browser-side check of them (plan 6.2).
// All are unsigned classic transactions on testnet; the owner's Privy wallet signs their hash.
import { Account, Asset, FeeBumpTransaction, Memo, Operation, TransactionBuilder, type Transaction, type xdr } from "@stellar/stellar-sdk";
import { BASE_FEE_STROOPS, NETWORK_PASSPHRASE, USDC } from "@pera/core/constants";
import { PeraError, errorMessage } from "@pera/core/errors";
import { fromBase64, fromHex, toHex, utf8OrNull } from "./encoding";
import { extraPreconditions, txPreconditions } from "./preconditions";
import { parseTxEnvelope } from "./sign";
import { assertAccountId, parseSequence, resolveNow } from "./validate";

/** manage_data entry that records the active grant's rules hash on the owner's account. */
export const GRANT_DATA_NAME = "pera.grant";
/** Memo of the grant record transaction. */
export const GRANT_MEMO = "pera grant";
/** Validity window of every owner transaction built here, in seconds. */
export const OWNER_TX_TIMEOUT_SEC = 300;
/** inspectOwnerTx refuses a maxTime later than now + this (window plus clock skew), so a signed tx cannot be held back. */
export const OWNER_TX_MAX_FUTURE_SEC = 900;
/** Highest fee per operation inspectOwnerTx accepts: 10 × base fee (plan 5.2 rule 4, classic). */
export const OWNER_TX_MAX_FEE_PER_OP = BigInt(BASE_FEE_STROOPS) * 10n;
/** Limit Operation.changeTrust sets by default (int64 max in stroops): opening a trustline, never removing one. */
export const MAX_TRUST_LIMIT = "922337203685.4775807";

/**
 * How far the kill transaction bumps the owner's sequence past its own: bumpTo = txSeq + 2^32.
 *
 * A transaction without a minSeqNum precondition is valid only while the account sequence is exactly
 * one below its own, and the transactions pera builds carry none. After the kill the sequence is
 * txSeq + 2^32, so every transaction signed but not yet submitted, and anything pipelined up to 2^32
 * behind it, fails with tx_bad_seq. 2^32 is one ledger's worth of sequence space (new accounts start at
 * ledgerSeq << 32): far beyond any backlog pera could build, yet far below the point where accountMerge
 * fails with ACCOUNT_MERGE_SEQNUM_TOO_FAR (sequence >= currentLedger << 32), which a bump to int64 max
 * would cause for good. A signed transaction with a minSeqNum could outlive the bump; the policy caps
 * every transaction pera signs at maxTime <= now + 5 min (rule 4), which bounds that window.
 */
export const KILL_SEQUENCE_BUMP = 1n << 32n;

export type OwnerTxKind = "trustline" | "grant" | "grant_clear" | "kill";

export interface OwnerTx {
  /** Unsigned transaction envelope, base64 XDR. */
  xdr: string;
  /** Testnet transaction hash, hex: what the owner signs. */
  hashHex: string;
}

export interface OwnerTxParams {
  /** The owner's G… account: transaction and operation source. */
  owner: string;
  /** The account's current sequence number (base-10); the transaction uses sequence + 1. */
  sequence: string;
  /** Unix time in seconds the validity window starts from (default: this machine's clock). */
  nowSec?: number;
}

export interface TrustlineAsset {
  code: string;
  issuer: string;
}

function ownerTx(
  p: OwnerTxParams,
  ops: xdr.Operation[],
  opts: { memo?: Memo; headroom?: bigint } = {},
): OwnerTx {
  assertAccountId(p.owner, "owner");
  parseSequence(p.sequence, opts.headroom ?? 1n);
  const now = resolveNow(p.nowSec);
  const builder = new TransactionBuilder(new Account(p.owner, p.sequence), {
    fee: String(BASE_FEE_STROOPS),
    networkPassphrase: NETWORK_PASSPHRASE,
    // minTime 0: a browser clock running ahead must not make the tx tx_too_early.
    timebounds: { minTime: 0, maxTime: now + OWNER_TX_TIMEOUT_SEC },
    ...(opts.memo ? { memo: opts.memo } : {}),
  });
  for (const op of ops) builder.addOperation(op);
  const tx = builder.build();
  return { xdr: tx.toXdr(), hashHex: toHex(tx.hash()) };
}

function rulesHashBytes(rulesHashHex: unknown): Uint8Array {
  const bytes = typeof rulesHashHex === "string" && /^[0-9a-fA-F]{64}$/.test(rulesHashHex) ? fromHex(rulesHashHex) : null;
  if (!bytes) throw new PeraError("invalid_rules_hash", "rulesHashHex must be a 64-character hex sha256 digest");
  return bytes;
}

function trustAsset(asset: TrustlineAsset): Asset {
  try {
    return new Asset(asset.code, asset.issuer);
  } catch (e) {
    throw new PeraError("invalid_asset", `invalid trustline asset: ${errorMessage(e)}`, { cause: e });
  }
}

/** Opens a trustline (default: Circle testnet USDC) with the maximum limit. */
export function buildTrustlineTx(p: OwnerTxParams & { asset?: TrustlineAsset }): OwnerTx {
  const op = Operation.changeTrust({ asset: trustAsset(p.asset ?? USDC) });
  return ownerTx(p, [op]);
}

/**
 * Records a grant: one manageData("pera.grant", 32-byte rules hash), memo "pera grant", fee 100,
 * valid until now + 300 s. The hash is sha256(JCS(rules)) from @pera/policy. minTime stays 0 like the
 * other owner transactions: a lower bound adds nothing here and a clock ahead of the last closed
 * ledger would make the signed envelope tx_too_early.
 */
export function buildGrantRecordTx(p: OwnerTxParams & { rulesHashHex: string }): OwnerTx {
  const op = Operation.manageData({ name: GRANT_DATA_NAME, value: rulesHashBytes(p.rulesHashHex) });
  return ownerTx(p, [op], { memo: Memo.text(GRANT_MEMO) });
}

/** Deletes the grant record (returns its 0.5 XLM reserve). The account must hold the entry, else the tx fails. */
export function buildGrantClearTx(p: OwnerTxParams): OwnerTx {
  return ownerTx(p, [Operation.manageData({ name: GRANT_DATA_NAME, value: null })]);
}

/**
 * Kill switch (plan 5.6): deletes the grant record and bumps the sequence by KILL_SEQUENCE_BUMP. Read
 * the record first: deleting an absent entry fails the whole transaction (MANAGE_DATA_NAME_NOT_FOUND),
 * bump included, so pass recordPresent: false for a bump-only kill. A browser should pass nowSec from
 * the network's clock (e.g. Horizon's latest ledger close time) when its own clock may be off.
 */
export function buildKillTx(p: OwnerTxParams & { recordPresent?: boolean }): OwnerTx & { bumpTo: string } {
  const bumpTo = (parseSequence(p.sequence, 1n + KILL_SEQUENCE_BUMP) + 1n + KILL_SEQUENCE_BUMP).toString();
  const ops = [
    ...(p.recordPresent === false ? [] : [Operation.manageData({ name: GRANT_DATA_NAME, value: null })]),
    Operation.bumpSequence({ bumpTo }),
  ];
  return { ...ownerTx(p, ops, { headroom: 1n + KILL_SEQUENCE_BUMP }), bumpTo };
}

/** Hex of a pera.grant value (base64 as Horizon serves it, or raw bytes); null when absent or not 32 bytes. */
export function parseGrantRecordValue(value: string | Uint8Array | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  const bytes = typeof value === "string" ? fromBase64(value) : value;
  return bytes && bytes.length === 32 ? toHex(bytes) : null;
}

// ---------------------------------------------------------------------------
// Browser-side verification (plan 6.2)
// ---------------------------------------------------------------------------

export interface InspectOwnerTxOptions {
  owner: string;
  kind: OwnerTxKind;
  /** grant: the 64-hex sha256(JCS(rules)) the record value must equal. Required for kind "grant". */
  rulesHashHex?: string;
  /** kill: whether the grant record exists, so the kill must delete it (default true, plan 6.2); false accepts only a bump-only kill. */
  recordPresent?: boolean;
  /** trustline: expected asset (default Circle testnet USDC). */
  asset?: TrustlineAsset;
  /** Hash the server says the owner is signing; must equal the testnet hash computed here. */
  hashHex?: string;
  /** The account's current sequence; when given the transaction must use sequence + 1. */
  sequence?: string;
  /** Unix time in seconds (default: this machine's clock). */
  nowSec?: number;
}

export interface OwnerTxInspection {
  ok: boolean;
  /** "code: explanation" lines; empty when ok. */
  problems: string[];
  /** Testnet hash of the transaction; null when the XDR does not parse. */
  hashHex: string | null;
}

type OpRecord = Transaction["operations"][number];

const describeOps = (ops: OpRecord[]) => ops.map((o) => o.type).join(", ") || "none";

function checkGrantDelete(op: OpRecord, problems: string[], label: string): void {
  if (op.type !== "manageData") {
    problems.push(`op_type: ${label} must be manageData, got ${op.type}`);
    return;
  }
  if (op.name !== GRANT_DATA_NAME) problems.push(`wrong_name: ${label} writes "${op.name}", expected "${GRANT_DATA_NAME}"`);
  if (op.value !== undefined) problems.push(`wrong_value: ${label} must delete ${GRANT_DATA_NAME}, but it sets a value`);
}

/**
 * Checks an owner transaction against exactly what the matching builder produces: testnet, owner as
 * transaction and operation source, the expected operations and nothing else, plus guards on memo,
 * fee, preconditions and validity window. Never throws for a bad transaction; it lists the problems.
 */
export function inspectOwnerTx(envelopeXdr: string, opts: InspectOwnerTxOptions): OwnerTxInspection {
  const problems: string[] = [];
  let parsed: Transaction | FeeBumpTransaction;
  try {
    parsed = parseTxEnvelope(envelopeXdr);
  } catch (e) {
    return { ok: false, problems: [`invalid_xdr: ${errorMessage(e)}`], hashHex: null };
  }
  const hashHex = toHex(parsed.hash());
  const done = (): OwnerTxInspection => ({ ok: problems.length === 0, problems, hashHex });

  if (opts.hashHex !== undefined && opts.hashHex.toLowerCase() !== hashHex) {
    problems.push(`hash_mismatch: claimed hash ${opts.hashHex} is not this transaction's testnet hash ${hashHex}`);
  }
  if (parsed instanceof FeeBumpTransaction) {
    problems.push("fee_bump: owner transactions are never fee bumps");
    return done();
  }
  const tx = parsed;
  if (tx.source !== opts.owner) problems.push(`wrong_source: transaction source is ${tx.source}, expected the owner ${opts.owner}`);
  if (opts.sequence !== undefined) {
    let expected: string | null = null;
    try {
      expected = (parseSequence(opts.sequence) + 1n).toString();
    } catch {
      problems.push("wrong_sequence: the given account sequence is not a valid int64");
    }
    if (expected !== null && tx.sequence !== expected) {
      problems.push(`wrong_sequence: transaction sequence is ${tx.sequence}, expected ${expected}`);
    }
  }

  const ops = tx.operations;
  ops.forEach((op, i) => {
    if (op.source !== undefined && op.source !== opts.owner) {
      problems.push(`op_source: operation ${i + 1} (${op.type}) runs as ${op.source}, not the owner`);
    }
  });

  switch (opts.kind) {
    case "trustline": {
      const op = ops[0];
      if (ops.length !== 1 || !op) {
        problems.push(`op_count: expected exactly one changeTrust, got ${ops.length} operation(s): ${describeOps(ops)}`);
        break;
      }
      if (op.type !== "changeTrust") {
        problems.push(`op_type: expected changeTrust, got ${op.type}`);
        break;
      }
      const want = opts.asset ?? USDC;
      const line = op.line;
      if (!(line instanceof Asset) || line.isNative() || line.getCode() !== want.code || line.getIssuer() !== want.issuer) {
        const got = line instanceof Asset ? `${line.getCode()}:${line.getIssuer() ?? "native"}` : "a liquidity pool share";
        problems.push(`wrong_asset: trustline is for ${got}, expected ${want.code}:${want.issuer}`);
      }
      if (op.limit !== MAX_TRUST_LIMIT) problems.push(`wrong_limit: trustline limit is ${op.limit}, expected ${MAX_TRUST_LIMIT}`);
      break;
    }
    case "grant": {
      const op = ops[0];
      if (ops.length !== 1 || !op) {
        problems.push(`op_count: expected exactly one manageData, got ${ops.length} operation(s): ${describeOps(ops)}`);
        break;
      }
      if (op.type !== "manageData") {
        problems.push(`op_type: expected manageData, got ${op.type}`);
        break;
      }
      if (op.name !== GRANT_DATA_NAME) problems.push(`wrong_name: writes "${op.name}", expected "${GRANT_DATA_NAME}"`);
      const want = typeof opts.rulesHashHex === "string" && /^[0-9a-fA-F]{64}$/.test(opts.rulesHashHex) ? opts.rulesHashHex.toLowerCase() : null;
      if (want === null) {
        problems.push("missing_rules_hash: a grant check needs rulesHashHex (64 hex) to compare the record value with");
      } else if (!op.value) {
        problems.push(`wrong_value: the operation deletes ${GRANT_DATA_NAME} instead of writing the rules hash`);
      } else if (op.value.length !== 32 || toHex(op.value) !== want) {
        problems.push(`wrong_value: record value ${toHex(op.value)} is not the rules hash ${want}`);
      }
      break;
    }
    case "grant_clear": {
      const op = ops[0];
      if (ops.length !== 1 || !op) {
        problems.push(`op_count: expected exactly one manageData delete, got ${ops.length} operation(s): ${describeOps(ops)}`);
        break;
      }
      checkGrantDelete(op, problems, "the operation");
      break;
    }
    case "kill": {
      // Never inferred from the transaction itself: a server could otherwise drop the delete.
      const withDelete = opts.recordPresent ?? true;
      const expectedCount = withDelete ? 2 : 1;
      if (ops.length !== expectedCount) {
        problems.push(
          `op_count: expected ${withDelete ? "manageData delete + bumpSequence" : "bumpSequence only"}, got ${ops.length} operation(s): ${describeOps(ops)}`,
        );
        break;
      }
      if (withDelete && ops[0]) checkGrantDelete(ops[0], problems, "operation 1");
      const bump = ops[expectedCount - 1];
      if (!bump || bump.type !== "bumpSequence") {
        problems.push(`op_type: the last operation must be bumpSequence, got ${bump?.type ?? "none"}`);
        break;
      }
      const wantBump = (BigInt(tx.sequence) + KILL_SEQUENCE_BUMP).toString();
      if (bump.bumpTo !== wantBump) problems.push(`wrong_bump: bumpTo is ${bump.bumpTo}, expected ${wantBump} (tx sequence + 2^32)`);
      break;
    }
    default:
      problems.push(`unknown_kind: ${String(opts.kind)}`);
  }

  // Memo: only the grant record carries one.
  const memo = tx.memo;
  if (opts.kind === "grant") {
    const text = memo.type === "text" ? (typeof memo.value === "string" ? memo.value : memo.value ? utf8OrNull(memo.value) : null) : null;
    if (text !== GRANT_MEMO) problems.push(`wrong_memo: expected text memo "${GRANT_MEMO}", got ${memo.type}`);
  } else if (memo.type !== "none") {
    problems.push(`wrong_memo: expected no memo, got a ${memo.type} memo`);
  }

  // Fee: the owner pays it; cap it at 10 × base fee per operation.
  const maxFee = OWNER_TX_MAX_FEE_PER_OP * BigInt(Math.max(ops.length, 1));
  if (BigInt(tx.fee) > maxFee) problems.push(`fee_too_high: fee is ${tx.fee} stroops, at most ${maxFee} allowed`);

  // Preconditions the builders never set (read from the XDR; minSeqNum would survive the kill bump).
  const pre = extraPreconditions(txPreconditions(tx));
  if (pre.length > 0) problems.push(`preconditions: unexpected ${pre.join(", ")}`);

  // Validity window: must end, and soon, so a signed transaction cannot be held and submitted later.
  let now: number | null = null;
  try {
    now = resolveNow(opts.nowSec);
  } catch (e) {
    problems.push(`invalid_time: ${errorMessage(e)}`);
  }
  const maxTime = tx.timeBounds ? BigInt(tx.timeBounds.maxTime) : 0n;
  if (maxTime === 0n) problems.push("no_expiry: the transaction has no maxTime");
  else if (now !== null && maxTime > BigInt(now + OWNER_TX_MAX_FUTURE_SEC)) {
    problems.push(`expiry_too_far: maxTime ${maxTime} is more than ${OWNER_TX_MAX_FUTURE_SEC} s ahead`);
  }

  return done();
}
