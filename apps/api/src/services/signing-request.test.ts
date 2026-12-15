import { createHash } from "node:crypto";
import { authEntryPayload, sep53HashHex, txHashHex } from "@pera/stellar";
import { ALICE, OWNER, byAddress, call, contract } from "@pera/stellar/testing";
import { Account, Asset, Networks, Operation, TransactionBuilder, buildAuthorizationEntryPreimage, xdr } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import type { SigningRequest } from "../tools/types";
import { checkSigningRequest } from "./signing-request";

const CONTRACT = contract(7);

function payment(passphrase: string = Networks.TESTNET): { xdr: string; tx: ReturnType<TransactionBuilder["build"]> } {
  const tx = new TransactionBuilder(new Account(OWNER, "41"), { fee: "100", networkPassphrase: passphrase, timebounds: { minTime: 0, maxTime: 2_000_000_000 } })
    .addOperation(Operation.payment({ destination: ALICE, asset: Asset.native(), amount: "1" }))
    .build();
  return { xdr: tx.toXDR(), tx };
}

const entryXdr = (expiration = 100, fn = "transfer"): string => byAddress(OWNER, expiration, call(CONTRACT, fn, [])).toXDR("base64");

function authRequest(validUntilLedger = 150, opts: { withEntry?: boolean } = {}): Extract<SigningRequest, { kind: "auth_entry" }> {
  const entry = entryXdr();
  const { preimageXdr, hashHex } = authEntryPayload(entry, validUntilLedger);
  return { kind: "auth_entry", preimageXdr, hashHex, validUntilLedger, ...(opts.withEntry === false ? {} : { entryXdr: entry }) };
}

const expectMismatch = (req: unknown) =>
  expect(() => checkSigningRequest(req as SigningRequest)).toThrow(expect.objectContaining({ code: "signing_request_mismatch" }));

describe("checkSigningRequest: transactions", () => {
  it("accepts the testnet hash and returns it in lower case", () => {
    const { xdr: envelope, tx } = payment();
    const hash = Buffer.from(tx.hash()).toString("hex");
    expect(checkSigningRequest({ kind: "tx", xdr: envelope, hashHex: hash })).toBe(hash);
    expect(checkSigningRequest({ kind: "tx", xdr: envelope, hashHex: hash.toUpperCase() })).toBe(hash);
  });

  it("refuses another hash, including the same transaction's mainnet hash", () => {
    const { xdr: envelope } = payment();
    expectMismatch({ kind: "tx", xdr: envelope, hashHex: "00".repeat(32) });
    const mainnet = payment(Networks.PUBLIC);
    // Same bytes, but the hash a mainnet signer would sign: never accepted (G5).
    expect(mainnet.xdr).toBe(envelope);
    expectMismatch({ kind: "tx", xdr: envelope, hashHex: Buffer.from(mainnet.tx.hash()).toString("hex") });
  });

  it("refuses an envelope that does not parse and a malformed hashHex", () => {
    const { xdr: envelope } = payment();
    expectMismatch({ kind: "tx", xdr: "not-xdr", hashHex: "ab".repeat(32) });
    expectMismatch({ kind: "tx", xdr: envelope, hashHex: txHashHex(envelope).slice(2) });
    expectMismatch({ kind: "tx", xdr: envelope, hashHex: `0x${txHashHex(envelope)}` });
    expectMismatch({ kind: "tx", xdr: envelope, hashHex: undefined });
  });
});

describe("checkSigningRequest: auth entries", () => {
  it("accepts sha256 of the testnet preimage, with or without the entry", () => {
    const withEntry = authRequest();
    const bytes = Buffer.from(withEntry.preimageXdr, "base64");
    expect(checkSigningRequest(withEntry)).toBe(createHash("sha256").update(bytes).digest("hex"));
    expect(checkSigningRequest(authRequest(150, { withEntry: false }))).toBe(withEntry.hashHex);
  });

  it("refuses a request whose validUntilLedger differs from the preimage", () => {
    expectMismatch({ ...authRequest(150), validUntilLedger: 151 });
  });

  it("refuses a preimage that is not built from the entry it names", () => {
    expectMismatch({ ...authRequest(150), entryXdr: entryXdr(100, "approve") });
  });

  it("refuses a wrong hash, a preimage for another network and garbage", () => {
    const req = authRequest();
    expectMismatch({ ...req, hashHex: "11".repeat(32) });
    const entry = xdr.SorobanAuthorizationEntry.fromXDR(entryXdr(), "base64");
    const mainnetPreimage = Buffer.from(buildAuthorizationEntryPreimage(entry, 150, Networks.PUBLIC).toXDR());
    expectMismatch({
      kind: "auth_entry",
      preimageXdr: mainnetPreimage.toString("base64"),
      hashHex: createHash("sha256").update(mainnetPreimage).digest("hex"),
      validUntilLedger: 150,
    });
    expectMismatch({ ...req, preimageXdr: "AAAA" });
  });
});

describe("checkSigningRequest: messages and anything else", () => {
  it("accepts the SEP-53 hash of the message", () => {
    expect(checkSigningRequest({ kind: "message", message: "hello", hashHex: sep53HashHex("hello") })).toBe(sep53HashHex("hello"));
  });

  it("refuses another message's hash and a missing message", () => {
    expectMismatch({ kind: "message", message: "hello", hashHex: sep53HashHex("hello!") });
    expectMismatch({ kind: "message", hashHex: sep53HashHex("") });
  });

  it("refuses unknown kinds and non-objects", () => {
    expectMismatch({ kind: "evm_tx", hashHex: "ab".repeat(32) });
    expectMismatch(null);
    expectMismatch("tx");
  });

  it("names the kind in the details and never echoes the artefact", () => {
    try {
      checkSigningRequest({ kind: "message", message: "secret-ish text", hashHex: "00".repeat(32) });
      expect.unreachable();
    } catch (e) {
      expect(e).toMatchObject({ code: "signing_request_mismatch", details: { kind: "message" } });
      expect(String((e as Error).message)).not.toContain("secret-ish text");
    }
  });
});
