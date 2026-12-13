import { bytesToHex, hexToBytes } from "@noble/hashes/utils.js";
import { Account, Asset, Keypair, Memo, Networks, Operation, TransactionBuilder, type Transaction, type xdr } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import { USDC } from "@pera/core/constants";
import { isPeraError } from "@pera/core/errors";
import { toBase64 } from "./encoding";
import {
  GRANT_DATA_NAME,
  GRANT_MEMO,
  KILL_SEQUENCE_BUMP,
  MAX_TRUST_LIMIT,
  OWNER_TX_TIMEOUT_SEC,
  buildGrantClearTx,
  buildGrantRecordTx,
  buildKillTx,
  buildTrustlineTx,
  inspectOwnerTx,
  parseGrantRecordValue,
  type InspectOwnerTxOptions,
} from "./owner-tx";
import { parseTxEnvelope } from "./sign";

const owner = Keypair.random().publicKey();
const attacker = Keypair.random().publicKey();
const SEQ = "123456789012";
const NOW = 1_800_000_000;
const RULES = "ab".repeat(32);
const OTHER_RULES = "cd".repeat(32);

function decode(envelope: string): Transaction {
  const tx = parseTxEnvelope(envelope);
  if (!("operations" in tx)) throw new Error("fee bump");
  return tx as Transaction;
}

function expectPeraError(fn: () => unknown, code: string): void {
  try {
    fn();
  } catch (e) {
    expect(isPeraError(e) ? e.code : e).toBe(code);
    return;
  }
  throw new Error(`expected PeraError ${code}`);
}

/** Hand-built variant of an owner transaction, for tampering. */
function craft(p: {
  ops: xdr.Operation[];
  source?: string;
  seq?: string;
  fee?: string;
  memo?: Memo;
  maxTime?: number;
  minAccountSequence?: string;
  extraSigners?: string[];
}): string {
  const builder = new TransactionBuilder(new Account(p.source ?? owner, p.seq ?? SEQ), {
    fee: p.fee ?? "100",
    networkPassphrase: Networks.TESTNET,
    timebounds: { minTime: 0, maxTime: p.maxTime ?? NOW + OWNER_TX_TIMEOUT_SEC },
    ...(p.memo ? { memo: p.memo } : {}),
    ...(p.minAccountSequence ? { minAccountSequence: p.minAccountSequence } : {}),
    ...(p.extraSigners ? { extraSigners: p.extraSigners } : {}),
  });
  for (const op of p.ops) builder.addOperation(op);
  return builder.build().toXdr();
}

const grantOp = (value: string = RULES, name = GRANT_DATA_NAME) => Operation.manageData({ name, value: hexToBytes(value) });
const deleteOp = (name = GRANT_DATA_NAME) => Operation.manageData({ name, value: null });
const bumpOp = (bumpTo: bigint) => Operation.bumpSequence({ bumpTo: bumpTo.toString() });
const txSeq = BigInt(SEQ) + 1n;

function problemCodes(envelope: string, opts: Partial<InspectOwnerTxOptions> & Pick<InspectOwnerTxOptions, "kind">): string[] {
  const res = inspectOwnerTx(envelope, { owner, nowSec: NOW, ...opts });
  expect(res.ok).toBe(res.problems.length === 0);
  return res.problems.map((p) => p.split(":", 1)[0]!);
}

describe("owner transaction builders", () => {
  it("buildTrustlineTx: one changeTrust to Circle USDC with the maximum limit", () => {
    const built = buildTrustlineTx({ owner, sequence: SEQ, nowSec: NOW });
    const tx = decode(built.xdr);
    expect(built.hashHex).toBe(bytesToHex(tx.hash()));
    expect(tx.source).toBe(owner);
    expect(tx.sequence).toBe(txSeq.toString());
    expect(tx.fee).toBe("100");
    expect(tx.memo.type).toBe("none");
    expect(tx.timeBounds).toEqual({ minTime: "0", maxTime: String(NOW + OWNER_TX_TIMEOUT_SEC) });
    expect(tx.operations).toHaveLength(1);
    const op = tx.operations[0]!;
    if (op.type !== "changeTrust" || !(op.line instanceof Asset)) throw new Error("expected changeTrust");
    expect(op.line.getCode()).toBe(USDC.code);
    expect(op.line.getIssuer()).toBe(USDC.issuer);
    expect(op.limit).toBe(MAX_TRUST_LIMIT);
    expect(op.source).toBeUndefined();
    expect(inspectOwnerTx(built.xdr, { owner, kind: "trustline", nowSec: NOW, hashHex: built.hashHex })).toEqual({
      ok: true,
      problems: [],
      hashHex: built.hashHex,
    });
  });

  it("buildGrantRecordTx: one manageData(pera.grant, 32 bytes), memo, fee 100, valid until now+300", () => {
    const built = buildGrantRecordTx({ owner, sequence: SEQ, rulesHashHex: RULES.toUpperCase(), nowSec: NOW });
    const tx = decode(built.xdr);
    expect(tx.fee).toBe("100");
    expect(tx.timeBounds).toEqual({ minTime: "0", maxTime: String(NOW + 300) });
    expect(tx.memo.type).toBe("text");
    expect(new TextDecoder().decode(tx.memo.value as Uint8Array)).toBe(GRANT_MEMO);
    expect(tx.operations).toHaveLength(1);
    const op = tx.operations[0]!;
    if (op.type !== "manageData") throw new Error("expected manageData");
    expect(op.name).toBe(GRANT_DATA_NAME);
    expect(bytesToHex(op.value!)).toBe(RULES);
    expect(inspectOwnerTx(built.xdr, { owner, kind: "grant", rulesHashHex: RULES, nowSec: NOW }).ok).toBe(true);
    expect(inspectOwnerTx(built.xdr, { owner, kind: "grant", rulesHashHex: RULES.toUpperCase(), nowSec: NOW, sequence: SEQ }).ok).toBe(true);
  });

  it("buildGrantClearTx: one manageData delete of pera.grant", () => {
    const built = buildGrantClearTx({ owner, sequence: SEQ, nowSec: NOW });
    const op = decode(built.xdr).operations[0]!;
    if (op.type !== "manageData") throw new Error("expected manageData");
    expect(op.name).toBe(GRANT_DATA_NAME);
    expect(op.value).toBeUndefined();
    expect(problemCodes(built.xdr, { kind: "grant_clear" })).toEqual([]);
  });

  it("buildKillTx: delete + bumpSequence to txSeq + 2^32, or bump only", () => {
    const built = buildKillTx({ owner, sequence: SEQ, nowSec: NOW });
    const tx = decode(built.xdr);
    expect(built.bumpTo).toBe((txSeq + KILL_SEQUENCE_BUMP).toString());
    expect(tx.fee).toBe("200");
    expect(tx.operations.map((o) => o.type)).toEqual(["manageData", "bumpSequence"]);
    const bump = tx.operations[1]!;
    if (bump.type !== "bumpSequence") throw new Error("expected bumpSequence");
    expect(bump.bumpTo).toBe(built.bumpTo);
    expect(problemCodes(built.xdr, { kind: "kill" })).toEqual([]);
    expect(problemCodes(built.xdr, { kind: "kill", recordPresent: true })).toEqual([]);

    const bumpOnly = buildKillTx({ owner, sequence: SEQ, nowSec: NOW, recordPresent: false });
    expect(decode(bumpOnly.xdr).operations.map((o) => o.type)).toEqual(["bumpSequence"]);
    expect(problemCodes(bumpOnly.xdr, { kind: "kill", recordPresent: false })).toEqual([]);
    // The browser read the record: the shape must match what it saw, and by default the record is deleted.
    expect(problemCodes(bumpOnly.xdr, { kind: "kill" })).toContain("op_count");
    expect(problemCodes(bumpOnly.xdr, { kind: "kill", recordPresent: true })).toContain("op_count");
    expect(problemCodes(built.xdr, { kind: "kill", recordPresent: false })).toContain("op_count");
  });

  it("validates inputs", () => {
    expectPeraError(() => buildTrustlineTx({ owner: "GNOPE", sequence: SEQ }), "invalid_address");
    expectPeraError(() => buildTrustlineTx({ owner: USDC.sac, sequence: SEQ }), "invalid_address");
    expectPeraError(() => buildGrantClearTx({ owner, sequence: "-1" }), "invalid_sequence");
    expectPeraError(() => buildGrantClearTx({ owner, sequence: "01" }), "invalid_sequence");
    expectPeraError(() => buildGrantClearTx({ owner, sequence: "9223372036854775807" }), "invalid_sequence");
    expectPeraError(() => buildKillTx({ owner, sequence: (2n ** 63n - 2n ** 32n).toString() }), "invalid_sequence");
    expectPeraError(() => buildGrantRecordTx({ owner, sequence: SEQ, rulesHashHex: "ab" }), "invalid_rules_hash");
    expectPeraError(() => buildGrantRecordTx({ owner, sequence: SEQ, rulesHashHex: "zz".repeat(32) }), "invalid_rules_hash");
    expectPeraError(() => buildTrustlineTx({ owner, sequence: SEQ, asset: { code: "TOOLONGASSETCODE", issuer: USDC.issuer } }), "invalid_asset");
    expectPeraError(() => buildTrustlineTx({ owner, sequence: SEQ, nowSec: 1.5 }), "invalid_time");
  });

  it("uses this machine's clock when nowSec is omitted", () => {
    const before = Math.floor(Date.now() / 1000);
    const tx = decode(buildGrantClearTx({ owner, sequence: SEQ }).xdr);
    const maxTime = Number(tx.timeBounds!.maxTime);
    expect(maxTime).toBeGreaterThanOrEqual(before + OWNER_TX_TIMEOUT_SEC);
    expect(maxTime).toBeLessThanOrEqual(Math.floor(Date.now() / 1000) + OWNER_TX_TIMEOUT_SEC);
  });
});

describe("inspectOwnerTx rejects tampered transactions", () => {
  const grantMemo = Memo.text(GRANT_MEMO);

  it("an extra operation", () => {
    const extra = Operation.payment({ destination: attacker, asset: Asset.native(), amount: "1000" });
    expect(problemCodes(craft({ ops: [grantOp(), extra], memo: grantMemo }), { kind: "grant", rulesHashHex: RULES })).toContain("op_count");
    expect(problemCodes(craft({ ops: [deleteOp(), extra] }), { kind: "grant_clear" })).toContain("op_count");
    expect(problemCodes(craft({ ops: [deleteOp(), bumpOp(txSeq + KILL_SEQUENCE_BUMP), extra] }), { kind: "kill" })).toContain("op_count");
    const trust = Operation.changeTrust({ asset: new Asset(USDC.code, USDC.issuer) });
    expect(problemCodes(craft({ ops: [trust, extra] }), { kind: "trustline" })).toContain("op_count");
  });

  it("another source, at transaction or operation level", () => {
    expect(problemCodes(craft({ ops: [grantOp()], memo: grantMemo, source: attacker }), { kind: "grant", rulesHashHex: RULES })).toContain(
      "wrong_source",
    );
    const opFromAttacker = Operation.manageData({ name: GRANT_DATA_NAME, value: hexToBytes(RULES), source: attacker });
    expect(problemCodes(craft({ ops: [opFromAttacker], memo: grantMemo }), { kind: "grant", rulesHashHex: RULES })).toEqual(["op_source"]);
  });

  it("a wrong data name or value", () => {
    expect(problemCodes(craft({ ops: [grantOp(RULES, "pera.grant2")], memo: grantMemo }), { kind: "grant", rulesHashHex: RULES })).toEqual([
      "wrong_name",
    ]);
    expect(problemCodes(craft({ ops: [grantOp(OTHER_RULES)], memo: grantMemo }), { kind: "grant", rulesHashHex: RULES })).toEqual([
      "wrong_value",
    ]);
    const short = Operation.manageData({ name: GRANT_DATA_NAME, value: hexToBytes(RULES.slice(0, 62)) });
    expect(problemCodes(craft({ ops: [short], memo: grantMemo }), { kind: "grant", rulesHashHex: RULES })).toEqual(["wrong_value"]);
    expect(problemCodes(craft({ ops: [deleteOp()], memo: grantMemo }), { kind: "grant", rulesHashHex: RULES })).toEqual(["wrong_value"]);
    expect(problemCodes(craft({ ops: [grantOp()], memo: grantMemo }), { kind: "grant" })).toEqual(["missing_rules_hash"]);
    expect(problemCodes(craft({ ops: [grantOp()] }), { kind: "grant_clear" })).toEqual(["wrong_value"]);
    expect(problemCodes(craft({ ops: [deleteOp("other")] }), { kind: "grant_clear" })).toEqual(["wrong_name"]);
  });

  it("a wrong trustline asset or a trustline removal", () => {
    const fake = Operation.changeTrust({ asset: new Asset(USDC.code, attacker) });
    expect(problemCodes(craft({ ops: [fake] }), { kind: "trustline" })).toEqual(["wrong_asset"]);
    const remove = Operation.changeTrust({ asset: new Asset(USDC.code, USDC.issuer), limit: "0" });
    expect(problemCodes(craft({ ops: [remove] }), { kind: "trustline" })).toEqual(["wrong_limit"]);
    expect(problemCodes(craft({ ops: [deleteOp()] }), { kind: "trustline" })).toEqual(["op_type"]);
  });

  it("a kill whose bump is too small or missing, or that writes instead of deleting", () => {
    expect(problemCodes(craft({ ops: [deleteOp(), bumpOp(txSeq + 1n)] }), { kind: "kill" })).toEqual(["wrong_bump"]);
    expect(problemCodes(craft({ ops: [deleteOp(), bumpOp(2n ** 62n)] }), { kind: "kill" })).toEqual(["wrong_bump"]);
    expect(problemCodes(craft({ ops: [deleteOp()] }), { kind: "kill" })).toEqual(["op_count"]);
    expect(problemCodes(craft({ ops: [bumpOp(txSeq + KILL_SEQUENCE_BUMP), deleteOp()] }), { kind: "kill" })).toEqual(["op_type", "op_type"]);
    expect(problemCodes(craft({ ops: [grantOp(OTHER_RULES), bumpOp(txSeq + KILL_SEQUENCE_BUMP)] }), { kind: "kill" })).toEqual(["wrong_value"]);
    expect(problemCodes(craft({ ops: [deleteOp("pera.other"), bumpOp(txSeq + KILL_SEQUENCE_BUMP)] }), { kind: "kill" })).toEqual(["wrong_name"]);
    // A bump-only kill passes only when the caller says the record is absent.
    expect(problemCodes(craft({ ops: [bumpOp(txSeq + KILL_SEQUENCE_BUMP)] }), { kind: "kill" })).toEqual(["op_count"]);
    expect(problemCodes(craft({ ops: [bumpOp(txSeq + KILL_SEQUENCE_BUMP)] }), { kind: "kill", recordPresent: false })).toEqual([]);
  });

  it("a wrong memo", () => {
    expect(problemCodes(craft({ ops: [grantOp()] }), { kind: "grant", rulesHashHex: RULES })).toEqual(["wrong_memo"]);
    expect(problemCodes(craft({ ops: [grantOp()], memo: Memo.text("pera grant!") }), { kind: "grant", rulesHashHex: RULES })).toEqual([
      "wrong_memo",
    ]);
    expect(problemCodes(craft({ ops: [deleteOp()], memo: Memo.id("1") }), { kind: "grant_clear" })).toEqual(["wrong_memo"]);
  });

  it("a fee the owner should not pay", () => {
    expect(problemCodes(craft({ ops: [deleteOp()], fee: "1001" }), { kind: "grant_clear" })).toEqual(["fee_too_high"]);
    expect(problemCodes(craft({ ops: [deleteOp()], fee: "1000" }), { kind: "grant_clear" })).toEqual([]);
  });

  it("preconditions, a missing expiry or an expiry far ahead", () => {
    // minSeqNum 0 would keep the tx valid at any lower account sequence; the SDK getter does not show it.
    expect(problemCodes(craft({ ops: [deleteOp()], minAccountSequence: "0" }), { kind: "grant_clear" })).toEqual(["preconditions"]);
    expect(problemCodes(craft({ ops: [deleteOp()], minAccountSequence: "5" }), { kind: "grant_clear" })).toEqual(["preconditions"]);
    expect(problemCodes(craft({ ops: [deleteOp()], extraSigners: [attacker] }), { kind: "grant_clear" })).toEqual(["preconditions"]);
    expect(problemCodes(craft({ ops: [deleteOp()], maxTime: 0 }), { kind: "grant_clear" })).toEqual(["no_expiry"]);
    expect(problemCodes(craft({ ops: [deleteOp()], maxTime: NOW + 86_400 }), { kind: "grant_clear" })).toEqual(["expiry_too_far"]);
  });

  it("a hash that is not this transaction's testnet hash", () => {
    const built = buildGrantClearTx({ owner, sequence: SEQ, nowSec: NOW });
    const pubnetHash = bytesToHex(TransactionBuilder.fromXdr(built.xdr, Networks.PUBLIC).hash());
    expect(problemCodes(built.xdr, { kind: "grant_clear", hashHex: pubnetHash })).toEqual(["hash_mismatch"]);
    expect(problemCodes(built.xdr, { kind: "grant_clear", hashHex: built.hashHex.toUpperCase() })).toEqual([]);
  });

  it("a sequence other than the account's next", () => {
    const built = buildGrantClearTx({ owner, sequence: SEQ, nowSec: NOW });
    expect(problemCodes(built.xdr, { kind: "grant_clear", sequence: (BigInt(SEQ) + 5n).toString() })).toEqual(["wrong_sequence"]);
    expect(problemCodes(built.xdr, { kind: "grant_clear", sequence: SEQ })).toEqual([]);
  });

  it("a fee bump, a different kind or garbage", () => {
    const inner = decode(buildGrantClearTx({ owner, sequence: SEQ, nowSec: NOW }).xdr);
    const feeBump = TransactionBuilder.buildFeeBumpTransaction(attacker, "200", inner, Networks.TESTNET).toXdr();
    expect(problemCodes(feeBump, { kind: "grant_clear" })).toEqual(["fee_bump"]);
    const grant = buildGrantRecordTx({ owner, sequence: SEQ, rulesHashHex: RULES, nowSec: NOW }).xdr;
    expect(inspectOwnerTx(grant, { owner, kind: "kill", nowSec: NOW }).ok).toBe(false);
    expect(inspectOwnerTx(grant, { owner, kind: "grant_clear", nowSec: NOW }).ok).toBe(false);
    const garbage = inspectOwnerTx("AAAA", { owner, kind: "grant", nowSec: NOW });
    expect(garbage.ok).toBe(false);
    expect(garbage.hashHex).toBeNull();
    expect(garbage.problems[0]).toMatch(/^invalid_xdr:/);
  });
});

describe("parseGrantRecordValue", () => {
  it("returns hex for 32 bytes and null otherwise", () => {
    expect(parseGrantRecordValue(toBase64(hexToBytes(RULES)))).toBe(RULES);
    expect(parseGrantRecordValue(hexToBytes(RULES))).toBe(RULES);
    expect(parseGrantRecordValue(toBase64(new Uint8Array(31)))).toBeNull();
    expect(parseGrantRecordValue("not base64")).toBeNull();
    expect(parseGrantRecordValue(null)).toBeNull();
    expect(parseGrantRecordValue(undefined)).toBeNull();
  });
});
