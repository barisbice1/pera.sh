import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, hexToBytes, utf8ToBytes } from "@noble/hashes/utils.js";
import {
  Account,
  Address,
  Keypair,
  Networks,
  Operation,
  TransactionBuilder,
  authorizeEntry,
  nativeToScVal,
  xdr,
} from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import { XLM_SAC } from "@pera/core/constants";
import { isPeraError } from "@pera/core/errors";
import { toBase64 } from "./encoding";
import {
  applyAuthEntrySignature,
  attachSignature,
  authEntryAddress,
  authEntryPayload,
  innerTxHashHex,
  inspectAuthPreimage,
  normaliseSignature,
  parseTxEnvelope,
  sep53Hash,
  sep53HashHex,
  signAuthEntry,
  txHash,
  txHashHex,
  verifySep53,
  verifySignature,
} from "./sign";

// Keypair.random stands in for the owner's Privy wallet (tests only).
const owner = Keypair.random();
const stranger = Keypair.random();

function expectPeraError(fn: () => unknown, code: string): void {
  try {
    fn();
  } catch (e) {
    expect(isPeraError(e) ? e.code : e).toBe(code);
    return;
  }
  throw new Error(`expected PeraError ${code}`);
}

async function expectPeraErrorAsync(p: Promise<unknown>, code: string): Promise<void> {
  try {
    await p;
  } catch (e) {
    expect(isPeraError(e) ? e.code : e).toBe(code);
    return;
  }
  throw new Error(`expected PeraError ${code}`);
}

function bumpTx(source = owner.publicKey(), seq = "1000") {
  return new TransactionBuilder(new Account(source, seq), { fee: "100", networkPassphrase: Networks.TESTNET })
    .addOperation(Operation.bumpSequence({ bumpTo: "5000" }))
    .setTimeout(300)
    .build();
}

function transferEntry(signer: string, credentials: "legacy" | "v2" | "source" = "legacy"): string {
  const invocation = new xdr.SorobanAuthorizedInvocation({
    function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
      new xdr.InvokeContractArgs({
        contractAddress: new Address(XLM_SAC).toScAddress(),
        functionName: "transfer",
        args: [new Address(signer).toScVal(), new Address(stranger.publicKey()).toScVal(), nativeToScVal(1000n, { type: "i128" })],
      }),
    ),
    subInvocations: [],
  });
  const creds = new xdr.SorobanAddressCredentials({
    address: new Address(signer).toScAddress(),
    nonce: 42n,
    signatureExpirationLedger: 0,
    signature: xdr.ScVal.scvVoid(),
  });
  const credentialsXdr =
    credentials === "source"
      ? xdr.SorobanCredentials.sorobanCredentialsSourceAccount()
      : credentials === "v2"
        ? xdr.SorobanCredentials.sorobanCredentialsAddressV2(creds)
        : xdr.SorobanCredentials.sorobanCredentialsAddress(creds);
  return new xdr.SorobanAuthorizationEntry({ credentials: credentialsXdr, rootInvocation: invocation }).toXdr("base64");
}

describe("transaction hashes", () => {
  it("hashes the envelope's transaction for testnet", () => {
    const tx = bumpTx();
    const envelope = tx.toXdr();
    expect(bytesToHex(txHash(envelope))).toBe(bytesToHex(tx.hash()));
    expect(txHashHex(envelope)).toBe(bytesToHex(tx.hash()));
    expect(innerTxHashHex(envelope)).toBe(txHashHex(envelope));
    // Same bytes parsed for another network hash differently: the testnet passphrase is what is used.
    const pubnet = TransactionBuilder.fromXdr(envelope, Networks.PUBLIC);
    expect(txHashHex(envelope)).not.toBe(bytesToHex(pubnet.hash()));
  });

  it("uses the fee-bump hash for a fee bump and exposes the inner hash", () => {
    const inner = bumpTx();
    const feeBump = TransactionBuilder.buildFeeBumpTransaction(stranger.publicKey(), "200", inner, Networks.TESTNET);
    const envelope = feeBump.toXdr();
    expect(txHashHex(envelope)).toBe(bytesToHex(feeBump.hash()));
    expect(innerTxHashHex(envelope)).toBe(bytesToHex(inner.hash()));
    expect(txHashHex(envelope)).not.toBe(innerTxHashHex(envelope));
  });

  it("rejects input that is not a transaction envelope", () => {
    expectPeraError(() => txHash("not base64!"), "invalid_xdr");
    expectPeraError(() => txHash(""), "invalid_xdr");
    expectPeraError(() => txHash(toBase64(new Uint8Array([1, 2, 3, 4]))), "invalid_xdr");
    expectPeraError(() => parseTxEnvelope(transferEntry(owner.publicKey())), "invalid_xdr");
  });
});

describe("normaliseSignature", () => {
  const sig = owner.sign(sha256(utf8ToBytes("x")));

  it("accepts raw bytes, base64, 0x-hex and bare hex", () => {
    const hex = bytesToHex(sig);
    for (const input of [sig, toBase64(sig), `0x${hex}`, hex, hex.toUpperCase(), `0X${hex.toUpperCase()}`]) {
      expect(bytesToHex(normaliseSignature(input))).toBe(hex);
    }
  });

  it("returns a copy", () => {
    const input = Uint8Array.from(sig);
    const out = normaliseSignature(input);
    input[0] = (input[0] ?? 0) ^ 0xff;
    expect(bytesToHex(out)).toBe(bytesToHex(sig));
  });

  it("rejects anything that is not 64 bytes", () => {
    for (const bad of [
      sig.subarray(0, 63),
      new Uint8Array(65),
      bytesToHex(sig).slice(2),
      `0x${bytesToHex(sig)}00`,
      "0xnothex",
      toBase64(new Uint8Array(32)),
      toBase64(sig).replace(/=+$/, ""), // unpadded base64 is not accepted
      "",
      42 as unknown as string,
    ]) {
      expectPeraError(() => normaliseSignature(bad), "bad_signature");
    }
  });
});

describe("verifySignature", () => {
  const hash = sha256(utf8ToBytes("payload"));
  const sig = owner.sign(hash);

  it("accepts the owner's signature over the hash (bytes or hex)", () => {
    expect(verifySignature(owner.publicKey(), hash, sig)).toBe(true);
    expect(verifySignature(owner.publicKey(), bytesToHex(hash), `0x${bytesToHex(sig)}`)).toBe(true);
  });

  it("is false for a tampered hash, a tampered signature, another key or a malformed signature", () => {
    const otherHash = sha256(utf8ToBytes("payload!"));
    const flipped = Uint8Array.from(sig);
    flipped[10] = (flipped[10] ?? 0) ^ 1;
    expect(verifySignature(owner.publicKey(), otherHash, sig)).toBe(false);
    expect(verifySignature(owner.publicKey(), hash, flipped)).toBe(false);
    expect(verifySignature(stranger.publicKey(), hash, sig)).toBe(false);
    expect(verifySignature(owner.publicKey(), hash, "garbage")).toBe(false);
    expect(verifySignature(owner.publicKey(), hash, new Uint8Array(64))).toBe(false);
  });

  it("throws for a malformed public key or hash", () => {
    expectPeraError(() => verifySignature("GABC", hash, sig), "invalid_public_key");
    expectPeraError(() => verifySignature(XLM_SAC, hash, sig), "invalid_public_key");
    expectPeraError(() => verifySignature(owner.publicKey(), hash.subarray(0, 31), sig), "invalid_hash");
    expectPeraError(() => verifySignature(owner.publicKey(), "abcd", sig), "invalid_hash");
  });
});

describe("attachSignature", () => {
  it("attaches a signature that verifies over the testnet hash", () => {
    const tx = bumpTx();
    const sig = owner.sign(tx.hash());
    const signed = parseTxEnvelope(attachSignature(tx.toXdr(), owner.publicKey(), `0x${bytesToHex(sig)}`));
    expect(signed.signatures).toHaveLength(1);
    expect(bytesToHex(signed.signatures[0]!.signature.value)).toBe(bytesToHex(sig));
    expect(owner.verify(signed.hash(), signed.signatures[0]!.signature.value)).toBe(true);
  });

  it("is idempotent for the same signature", () => {
    const tx = bumpTx();
    const sig = owner.sign(tx.hash());
    const once = attachSignature(tx.toXdr(), owner.publicKey(), sig);
    const twice = attachSignature(once, owner.publicKey(), sig);
    expect(twice).toBe(once);
    expect(parseTxEnvelope(twice).signatures).toHaveLength(1);
  });

  it("rejects a signature by another key, over another transaction or over another network's hash", () => {
    const tx = bumpTx();
    const other = bumpTx(owner.publicKey(), "2000");
    const pubnetHash = TransactionBuilder.fromXdr(tx.toXdr(), Networks.PUBLIC).hash();
    expectPeraError(() => attachSignature(tx.toXdr(), owner.publicKey(), stranger.sign(tx.hash())), "bad_signature");
    expectPeraError(() => attachSignature(tx.toXdr(), owner.publicKey(), owner.sign(other.hash())), "bad_signature");
    expectPeraError(() => attachSignature(tx.toXdr(), owner.publicKey(), owner.sign(pubnetHash)), "bad_signature");
    expectPeraError(() => attachSignature(tx.toXdr(), owner.publicKey(), "0x1234"), "bad_signature");
    expectPeraError(() => attachSignature(tx.toXdr(), "GNOTAKEY", owner.sign(tx.hash())), "invalid_public_key");
  });

  it("does not trust a bogus signature already sitting in the envelope", () => {
    const tx = bumpTx();
    const bogus = new Uint8Array(64).fill(7);
    tx.addDecoratedSignature(
      new xdr.DecoratedSignature({ hint: new xdr.SignatureHint(owner.signatureHint()), signature: new xdr.Signature(bogus) }),
    );
    expectPeraError(() => attachSignature(tx.toXdr(), owner.publicKey(), bogus), "bad_signature");
  });

  it("signs the outer hash of a fee bump", () => {
    const feeBump = TransactionBuilder.buildFeeBumpTransaction(owner.publicKey(), "200", bumpTx(stranger.publicKey()), Networks.TESTNET);
    const signed = parseTxEnvelope(attachSignature(feeBump.toXdr(), owner.publicKey(), owner.sign(feeBump.hash())));
    expect(signed.signatures).toHaveLength(1);
    expectPeraError(
      () => attachSignature(feeBump.toXdr(), owner.publicKey(), owner.sign(feeBump.innerTransaction.hash())),
      "bad_signature",
    );
  });
});

describe("authorization entries", () => {
  const until = 123_456;

  for (const credentials of ["legacy", "v2"] as const) {
    it(`payload hash equals what authorizeEntry signs (${credentials} credentials)`, async () => {
      const entryXdr = transferEntry(owner.publicKey(), credentials);
      const payload = authEntryPayload(entryXdr, until);
      let seen = "";
      await authorizeEntry(
        xdr.SorobanAuthorizationEntry.fromXdr(entryXdr, "base64"),
        async (_preimage, p) => {
          seen = bytesToHex(p);
          return { signature: owner.sign(p), publicKey: owner.publicKey() };
        },
        until,
        Networks.TESTNET,
      );
      expect(payload.hashHex).toBe(seen);
      expect(bytesToHex(sha256(Uint8Array.from(atob(payload.preimageXdr), (c) => c.charCodeAt(0))))).toBe(seen);

      const info = inspectAuthPreimage(payload.preimageXdr);
      expect(info.hashHex).toBe(seen);
      expect(info.signatureExpirationLedger).toBe(until);
      expect(info.address).toBe(credentials === "v2" ? owner.publicKey() : null);
    });

    it(`applyAuthEntrySignature yields exactly authorizeEntry's signed entry (${credentials})`, async () => {
      const entryXdr = transferEntry(owner.publicKey(), credentials);
      const { hashHex } = authEntryPayload(entryXdr, until);
      const sig = owner.sign(hexToBytes(hashHex));
      const applied = await applyAuthEntrySignature(entryXdr, until, owner.publicKey(), `0x${bytesToHex(sig)}`);
      const reference = await authorizeEntry(xdr.SorobanAuthorizationEntry.fromXdr(entryXdr, "base64"), owner, until, Networks.TESTNET);
      expect(applied).toBe(reference.toXdr("base64"));
    });

    it(`signAuthEntry passes only the payload hash to the signer (${credentials})`, async () => {
      const entryXdr = transferEntry(owner.publicKey(), credentials);
      const seen: string[] = [];
      const signed = await signAuthEntry(entryXdr, until, async (hash) => {
        seen.push(bytesToHex(hash));
        return `0x${bytesToHex(owner.sign(hash))}`;
      });
      const reference = await authorizeEntry(xdr.SorobanAuthorizationEntry.fromXdr(entryXdr, "base64"), owner, until, Networks.TESTNET);
      expect(seen).toEqual([authEntryPayload(entryXdr, until).hashHex]);
      expect(signed).toBe(reference.toXdr("base64"));
    });
  }

  it("reports the entry's address", () => {
    expect(authEntryAddress(transferEntry(owner.publicKey()))).toBe(owner.publicKey());
    expect(authEntryAddress(transferEntry(owner.publicKey(), "source"))).toBeNull();
  });

  it("refuses source-account entries, bad ledgers and bad XDR", async () => {
    expectPeraError(() => authEntryPayload(transferEntry(owner.publicKey(), "source"), until), "auth_entry_source_account");
    expectPeraError(() => authEntryPayload(transferEntry(owner.publicKey()), 0), "invalid_ledger");
    expectPeraError(() => authEntryPayload(transferEntry(owner.publicKey()), 1.5), "invalid_ledger");
    expectPeraError(() => authEntryPayload(transferEntry(owner.publicKey()), 2 ** 32), "invalid_ledger");
    expectPeraError(() => authEntryPayload(bumpTx().toXdr(), until), "invalid_xdr");
    await expectPeraErrorAsync(signAuthEntry(transferEntry(owner.publicKey(), "source"), until, async () => new Uint8Array(64)), "auth_entry_source_account");
  });

  it("refuses a wrong signer and a signature that does not match the payload", async () => {
    const entryXdr = transferEntry(owner.publicKey());
    const { hashHex } = authEntryPayload(entryXdr, until);
    await expectPeraErrorAsync(
      applyAuthEntrySignature(entryXdr, until, stranger.publicKey(), stranger.sign(hexToBytes(hashHex))),
      "auth_entry_wrong_signer",
    );
    // Signed for another expiration ledger: a different payload.
    const stale = owner.sign(hexToBytes(authEntryPayload(entryXdr, until + 1).hashHex));
    await expectPeraErrorAsync(applyAuthEntrySignature(entryXdr, until, owner.publicKey(), stale), "bad_signature");
    await expectPeraErrorAsync(applyAuthEntrySignature(entryXdr, until, owner.publicKey(), "nope"), "bad_signature");
    await expectPeraErrorAsync(signAuthEntry(entryXdr, until, async (h) => stranger.sign(h)), "bad_signature");
    await expectPeraErrorAsync(signAuthEntry(entryXdr, until, async () => "0x00"), "bad_signature");
    await expectPeraErrorAsync(
      signAuthEntry(entryXdr, until, async (h) => owner.sign(h), { publicKey: stranger.publicKey() }),
      "auth_entry_wrong_signer",
    );
  });

  it("passes signer errors through unchanged", async () => {
    const boom = new Error("privy unavailable");
    await expect(
      signAuthEntry(transferEntry(owner.publicKey()), until, async () => {
        throw boom;
      }),
    ).rejects.toBe(boom);
  });

  it("refuses an entry a contract must authorise", async () => {
    const entryXdr = transferEntry(XLM_SAC);
    expect(authEntryAddress(entryXdr)).toBe(XLM_SAC);
    await expectPeraErrorAsync(signAuthEntry(entryXdr, until, async (h) => owner.sign(h)), "auth_entry_not_account");
  });

  it("inspectAuthPreimage refuses other networks and other preimage types", () => {
    const entry = xdr.SorobanAuthorizationEntry.fromXdr(transferEntry(owner.publicKey()), "base64");
    const pubnetPreimage = xdr.HashIdPreimage.envelopeTypeSorobanAuthorization(
      new xdr.HashIdPreimageSorobanAuthorization({
        networkId: new xdr.Hash(sha256(utf8ToBytes(Networks.PUBLIC))),
        nonce: 42n,
        signatureExpirationLedger: until,
        invocation: entry.rootInvocation,
      }),
    );
    expectPeraError(() => inspectAuthPreimage(pubnetPreimage.toXdr("base64")), "wrong_network");
    expectPeraError(() => inspectAuthPreimage("AAAA"), "invalid_xdr");
  });
});

describe("SEP-53", () => {
  // Test vectors from SEP-53 v1.0.0 (Final). The key is the spec's published test key.
  const vectorKey = Keypair.fromSecret("SAKICEVQLYWGSOJS4WW7HZJWAHZVEEBS527LHK5V4MLJALYKICQCJXMW");
  const address = "GBXFXNDLV4LSWA4VB7YIL5GBD7BVNR22SGBTDKMO2SBZZHDXSKZYCP7L";
  const vectors: { message: string | Uint8Array; base64: string; hex: string }[] = [
    {
      message: "Hello, World!",
      base64: "fO5dbYhXUhBMhe6kId/cuVq/AfEnHRHEvsP8vXh03M1uLpi5e46yO2Q8rEBzu3feXQewcQE5GArp88u6ePK6BA==",
      hex: "7cee5d6d885752104c85eea421dfdcb95abf01f1271d11c4bec3fcbd7874dccd6e2e98b97b8eb23b643cac4073bb77de5d07b0710139180ae9f3cbba78f2ba04",
    },
    {
      message: "こんにちは、世界！",
      base64: "CDU265Xs8y3OWbB/56H9jPgUss5G9A0qFuTqH2zs2YDgTm+++dIfmAEceFqB7bhfN3am59lCtDXrCtwH2k1GBA==",
      hex: "083536eb95ecf32dce59b07fe7a1fd8cf814b2ce46f40d2a16e4ea1f6cecd980e04e6fbef9d21f98011c785a81edb85f3776a6e7d942b435eb0adc07da4d4604",
    },
    {
      message: Uint8Array.from(atob("2zZDP1sa1BVBfLP7TeeMk3sUbaxAkUhBhDiNdrksaFo="), (c) => c.charCodeAt(0)),
      base64: "VA1+7hefNwv2NKScH6n+Sljj15kLAge+M2wE7fzFOf+L0MMbssA1mwfJZRyyrhBORQRle10X1Dxpx+UOI4EbDQ==",
      hex: "540d7eee179f370bf634a49c1fa9fe4a58e3d7990b0207be336c04edfcc539ff8bd0c31bb2c0359b07c9651cb2ae104e4504657b5d17d43c69c7e50e23811b0d",
    },
  ];

  it("the vector key is the vector address", () => {
    expect(vectorKey.publicKey()).toBe(address);
  });

  for (const [i, v] of vectors.entries()) {
    it(`verifies spec vector ${i + 1} and reproduces its signature byte for byte`, () => {
      expect(verifySep53(address, v.message, v.base64)).toBe(true);
      expect(verifySep53(address, v.message, `0x${v.hex}`)).toBe(true);
      // ed25519 is deterministic: signing our hash with the vector key must give the published signature.
      expect(bytesToHex(vectorKey.sign(sep53Hash(v.message)))).toBe(v.hex);
      // And our hash is the SDK's built-in SEP-53 hash.
      expect(bytesToHex(vectorKey.signMessage(v.message))).toBe(v.hex);
      expect(vectorKey.verifyMessage(v.message, hexToBytes(v.hex))).toBe(true);
    });
  }

  it("hashes the prefixed UTF-8 bytes", () => {
    const expected = sha256(utf8ToBytes("Stellar Signed Message:\nHello, World!"));
    expect(sep53HashHex("Hello, World!")).toBe(bytesToHex(expected));
    expect(sep53HashHex(utf8ToBytes("Hello, World!"))).toBe(bytesToHex(expected));
  });

  it("rejects a tampered message, another signer and a bare-hash signature", () => {
    const v = vectors[0]!;
    expect(verifySep53(address, "Hello, World?", v.base64)).toBe(false);
    expect(verifySep53(owner.publicKey(), v.message, v.base64)).toBe(false);
    // A signature over the raw message hash without the SEP-53 prefix is not a SEP-53 signature.
    const unprefixed = vectorKey.sign(sha256(utf8ToBytes("Hello, World!")));
    expect(verifySep53(address, "Hello, World!", unprefixed)).toBe(false);
  });
});
