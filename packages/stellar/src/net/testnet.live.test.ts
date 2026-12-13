// Live checks against Stellar testnet (never on push):
//   pnpm vitest run --config vitest.live.config.ts packages/stellar
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, hexToBytes, utf8ToBytes } from "@noble/hashes/utils.js";
import { Account, Keypair, Operation, TransactionBuilder, rpc, xdr } from "@stellar/stellar-sdk";
import { beforeAll, describe, expect, it } from "vitest";
import { CCTP, NETWORK_PASSPHRASE, USDC, XLM_SAC } from "@pera/core/constants";
import { buildContractCallTx, contractArgsFromJson } from "../pure/contract-call";
import { buildGrantClearTx, buildGrantRecordTx, buildKillTx, buildTrustlineTx, inspectOwnerTx, type OwnerTx } from "../pure/owner-tx";
import {
  applyAuthEntrySignature,
  attachSignature,
  authEntryAddress,
  authEntryPayload,
  inspectAuthPreimage,
  signAuthEntry,
  txHashHex,
  verifySignature,
} from "../pure/sign";
import { accountExists, friendbot, getAccountSequence, getLatestLedger, getLatestLedgerInfo } from "./account";
import { getBalances } from "./balances";
import { readDataEntry, readGrantRecordHex } from "./data";
import { assemble, prepareContractCall, simulate, trySimulate } from "./simulate";
import { fetchContractSpec } from "./spec";
import { submitTransaction, waitForTx } from "./submit";

// Keypair.random stands in for the owner's Privy wallet (live tests only). It answers the way Privy
// raw sign does: "0x" + 128 hex over the 32-byte hash pera computed.
const owner = Keypair.random();
const ownerId = owner.publicKey();
const recipient = Keypair.random();
const recipientId = recipient.publicKey();
const privyRawSign = (hashHex: string): string => `0x${bytesToHex(owner.sign(hexToBytes(hashHex)))}`;

async function eventually<T>(read: () => Promise<T>, done: (value: T) => boolean, what: string, timeoutMs = 60_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (done(value)) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 1_000));
  }
}

async function signAndSubmit(built: OwnerTx) {
  const signature = privyRawSign(built.hashHex);
  expect(verifySignature(ownerId, built.hashHex, signature)).toBe(true);
  return submitTransaction(attachSignature(built.xdr, ownerId, signature));
}

/** RPC can trail Horizon by a ledger: wait until it shows the sequence move past `previous`. */
const sequenceAfter = (previous: string) => eventually(() => getAccountSequence(ownerId), (s) => s !== previous, `sequence past ${previous}`);

describe("Stellar testnet (live)", () => {
  beforeAll(async () => {
    await Promise.all([friendbot(ownerId), friendbot(recipientId)]);
    await eventually(() => accountExists(ownerId), Boolean, "the owner account");
    await eventually(() => accountExists(recipientId), Boolean, "the recipient account");
  });

  it("reads the latest ledger and tells missing accounts and entries apart", async () => {
    const latest = await getLatestLedgerInfo();
    expect(latest.sequence).toBeGreaterThan(0);
    expect(Math.abs(latest.closeTime - Date.now() / 1000)).toBeLessThan(120);
    expect(await getLatestLedger()).toBeGreaterThanOrEqual(latest.sequence);

    const nobody = Keypair.random().publicKey();
    expect(await accountExists(nobody)).toBe(false);
    await expect(getAccountSequence(nobody)).rejects.toMatchObject({ code: "account_not_found" });
    expect(await readDataEntry(nobody, "pera.grant")).toBeNull();
    expect(await readGrantRecordHex(ownerId)).toBeNull();
    // Friendbot again: an already funded account is not an error.
    await expect(friendbot(ownerId)).resolves.toBeUndefined();
  });

  it("records a grant, reads it back uncached, and the kill deletes it and voids a held transaction", async () => {
    const rulesHashHex = bytesToHex(sha256(utf8ToBytes(`pera live grant ${ownerId} ${Date.now()}`)));
    const seq = await getAccountSequence(ownerId);
    const { closeTime } = await getLatestLedgerInfo();
    const grant = buildGrantRecordTx({ owner: ownerId, sequence: seq, rulesHashHex, nowSec: closeTime });
    expect(inspectOwnerTx(grant.xdr, { owner: ownerId, kind: "grant", rulesHashHex, hashHex: grant.hashHex, sequence: seq })).toMatchObject({
      ok: true,
      problems: [],
    });
    expect(await signAndSubmit(grant)).toMatchObject({ status: "success", hash: grant.hashHex, via: "horizon" });
    expect(await readGrantRecordHex(ownerId)).toBe(rulesHashHex);

    const seq2 = await sequenceAfter(seq);
    expect(seq2).toBe((BigInt(seq) + 1n).toString());

    // Signed but never submitted, as a transaction pera signed could be when the owner pulls the kill switch.
    const held = buildGrantClearTx({ owner: ownerId, sequence: (BigInt(seq2) + 1n).toString(), nowSec: closeTime });
    const heldSigned = attachSignature(held.xdr, ownerId, privyRawSign(held.hashHex));

    const kill = buildKillTx({ owner: ownerId, sequence: seq2, nowSec: (await getLatestLedgerInfo()).closeTime });
    expect(inspectOwnerTx(kill.xdr, { owner: ownerId, kind: "kill", hashHex: kill.hashHex, sequence: seq2 }).ok).toBe(true);
    expect(await signAndSubmit(kill)).toMatchObject({ status: "success", hash: kill.hashHex, via: "horizon" });
    expect(await readGrantRecordHex(ownerId)).toBeNull();
    expect(await sequenceAfter(seq2)).toBe(kill.bumpTo);

    expect(await submitTransaction(heldSigned)).toMatchObject({ status: "failed", hash: held.hashHex, resultCode: "tx_bad_seq", rejected: true });
  });

  it("opens the USDC trustline", async () => {
    const trustline = buildTrustlineTx({ owner: ownerId, sequence: await getAccountSequence(ownerId) });
    expect(inspectOwnerTx(trustline.xdr, { owner: ownerId, kind: "trustline", hashHex: trustline.hashHex }).ok).toBe(true);
    expect(await signAndSubmit(trustline)).toMatchObject({ status: "success", hash: trustline.hashHex, via: "horizon" });
    const { classic } = await getBalances(ownerId);
    expect(classic).toContainEqual({ asset: USDC.sac, code: "USDC", issuer: USDC.issuer, amount: "0", limit: "9223372036854775807" });
  });

  it("simulates, assembles and submits an XLM SAC transfer built from the on-chain spec", async () => {
    const spec = await fetchContractSpec(XLM_SAC);
    const amount = 10_000_000n; // 1 XLM
    const args = contractArgsFromJson(spec, "transfer", { from: ownerId, to: recipientId, amount: amount.toString() });
    const before = await getBalances(recipientId);

    const unsimulated = buildContractCallTx({ source: ownerId, sequence: await getAccountSequence(ownerId), contract: XLM_SAC, fn: "transfer", args });
    const sim = await simulate(unsimulated);
    expect(sim.result?.retval.type).toBe("scvVoid");
    // The owner is the transaction source, so the transaction signature is its authorization.
    expect(sim.result?.auth.map((entry) => entry.credentials.type)).toEqual(["sorobanCredentialsSourceAccount"]);

    const prepared = await prepareContractCall({ source: ownerId, contract: XLM_SAC, fn: "transfer", args, timeoutSec: 120 });
    expect(prepared.hashHex).toBe(txHashHex(prepared.xdr));
    expect(BigInt(prepared.transaction.fee)).toBeGreaterThan(100n);
    const sent = await submitTransaction(attachSignature(prepared.xdr, ownerId, privyRawSign(prepared.hashHex)));
    expect(sent).toMatchObject({ status: "success", hash: prepared.hashHex, via: "rpc" });
    expect(sent.ledger).toBeGreaterThan(0);
    expect(await waitForTx(prepared.hashHex, { timeoutMs: 10_000 })).toMatchObject({ status: "success", ledger: sent.ledger });

    const after = await eventually(() => getBalances(recipientId), (b) => b.xlm !== before.xlm, "the recipient's new balance");
    expect(BigInt(after.xlm) - BigInt(before.xlm)).toBe(amount);
  });

  it("signs the owner's authorization entry for a transfer another account submits (the x402 shape)", async () => {
    const spec = await fetchContractSpec(XLM_SAC);
    const amount = 1_000_000n; // 0.1 XLM
    const args = contractArgsFromJson(spec, "transfer", { from: ownerId, to: recipientId, amount: amount.toString() });
    const seq = await getAccountSequence(recipientId);
    const call = buildContractCallTx({ source: recipientId, sequence: seq, contract: XLM_SAC, fn: "transfer", args, timeoutSec: 120 });
    const recorded = await simulate(call);
    const entries = recorded.result?.auth ?? [];
    expect(entries).toHaveLength(1);
    const entryXdr = entries[0]!.toXdr("base64");
    const credentials = entries[0]!.credentials.type;
    console.info(`[live] simulation recorded ${credentials} credentials`);
    expect(["sorobanCredentialsAddress", "sorobanCredentialsAddressV2"]).toContain(credentials);
    expect(authEntryAddress(entryXdr)).toBe(ownerId);

    const validUntil = recorded.latestLedger + 60;
    const payload = authEntryPayload(entryXdr, validUntil);
    const preimage = inspectAuthPreimage(payload.preimageXdr);
    expect(preimage).toMatchObject({ hashHex: payload.hashHex, signatureExpirationLedger: validUntil });
    // CAP-71 preimages bind the signer's address; the legacy one carries none.
    expect(preimage.address).toBe(credentials === "sorobanCredentialsAddressV2" ? ownerId : null);
    const signedEntry = await applyAuthEntrySignature(entryXdr, validUntil, ownerId, privyRawSign(payload.hashHex));
    expect(await signAuthEntry(entryXdr, validUntil, async (hash) => owner.sign(hash), { publicKey: ownerId })).toBe(signedEntry);

    // Re-simulating with the signed entry runs in enforcing mode: the host checks the owner's signature.
    const op = call.operations[0];
    if (op?.type !== "invokeHostFunction") throw new Error("expected invokeHostFunction");
    const withAuth = new TransactionBuilder(new Account(recipientId, seq), {
      fee: "100",
      networkPassphrase: NETWORK_PASSPHRASE,
      timebounds: { minTime: 0, maxTime: Number(call.timeBounds!.maxTime) },
    })
      .addOperation(Operation.invokeHostFunction({ func: op.func, auth: [xdr.SorobanAuthorizationEntry.fromXdr(signedEntry, "base64")] }))
      .build();
    const assembled = assemble(withAuth, await simulate(withAuth));
    assembled.sign(recipient);

    const ownerBefore = await getBalances(ownerId);
    expect(await submitTransaction(assembled.toXdr())).toMatchObject({ status: "success", hash: txHashHex(assembled.toXdr()), via: "rpc" });
    // The submitter paid the fee: the owner lost exactly the transfer.
    const ownerAfter = await eventually(() => getBalances(ownerId), (b) => b.xlm !== ownerBefore.xlm, "the owner's new balance");
    expect(BigInt(ownerBefore.xlm) - BigInt(ownerAfter.xlm)).toBe(amount);
  });

  it("reports a failing simulation with the contract error code", async () => {
    const spec = await fetchContractSpec(XLM_SAC);
    const args = contractArgsFromJson(spec, "transfer", { from: ownerId, to: recipientId, amount: (10n ** 15n).toString() });
    const tx = buildContractCallTx({ source: ownerId, sequence: await getAccountSequence(ownerId), contract: XLM_SAC, fn: "transfer", args });
    expect(rpc.Api.isSimulationError(await trySimulate(tx))).toBe(true);
    await expect(simulate(tx)).rejects.toMatchObject({ code: "simulation_failed", details: { contractErrorCode: 10 } });
  });

  it("reads XLM and trustlines from Horizon and token balances by simulation", async () => {
    const balances = await getBalances(ownerId, { tokens: [XLM_SAC, USDC.sac] });
    expect(balances.exists).toBe(true);
    expect(BigInt(balances.xlm)).toBeGreaterThan(0n);
    expect(balances.classic[0]).toEqual({ asset: XLM_SAC, code: "XLM", issuer: null, amount: balances.xlm });
    expect(balances.tokens).toEqual([
      { contract: XLM_SAC, amount: balances.xlm, decimals: 7, symbol: "native" },
      { contract: USDC.sac, amount: "0", decimals: 7, symbol: "USDC" },
    ]);
    expect(await getBalances(Keypair.random().publicKey())).toMatchObject({ exists: false, xlm: "0", classic: [] });
  });

  it("fetches the spec of a Wasm contract (CCTP TokenMessengerMinter)", async () => {
    const spec = await fetchContractSpec(CCTP.tokenMessengerMinter);
    expect(spec.funcs().map((f) => f.name.toString())).toContain("deposit_for_burn");
  });

  it("waitForTx reports a transaction the network never saw as unknown", async () => {
    const hash = bytesToHex(sha256(utf8ToBytes(`never submitted ${Date.now()}`)));
    expect(await waitForTx(hash, { timeoutMs: 3_000, pollMs: 1_000 })).toEqual({ status: "unknown", hash });
  });
});
