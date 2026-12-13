import { createHash } from "node:crypto";
import { USDC, isPeraError } from "@pera/core";
import { Address, Keypair, Networks, hash, nativeToScVal, xdr } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import { createGuardedStellarSigner, createOwnerStellarSigner, createPrivyStellarSigner, type SignerGuard } from "./signers";

const ownerKp = Keypair.random();
const owner = ownerKp.publicKey();
const payTo = Keypair.random().publicKey();
const guard: SignerGuard = { payTo, amount: "250000", asset: USDC.sac, maxLedger: 2000 };

function preimage(opts: { amount?: bigint; expiration?: number } = {}): string {
  const call = new xdr.InvokeContractArgs({
    contractAddress: Address.fromString(USDC.sac).toScAddress(),
    functionName: "transfer",
    args: [nativeToScVal(owner, { type: "address" }), nativeToScVal(payTo, { type: "address" }), nativeToScVal(opts.amount ?? 250000n, { type: "i128" })],
  });
  return xdr.HashIdPreimage.envelopeTypeSorobanAuthorizationWithAddress(
    new xdr.HashIdPreimageSorobanAuthorizationWithAddress({
      networkId: hash(Networks.TESTNET),
      nonce: 9n,
      signatureExpirationLedger: opts.expiration ?? 1990,
      address: Address.fromString(owner).toScAddress(),
      invocation: new xdr.SorobanAuthorizedInvocation({ function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(call), subInvocations: [] }),
    }),
  ).toXdr("base64");
}

const sha = (b64: string) => createHash("sha256").update(Buffer.from(b64, "base64")).digest();

/** Stands in for Privy raw_sign: signs the hash it is given with the test key. */
function standIn(kp = ownerKp, encode: (sig: Buffer) => string | Uint8Array = (s) => s.toString("hex")) {
  const calls: string[] = [];
  return {
    calls,
    rawSign: async (hashHex: string) => {
      calls.push(hashHex);
      // Keypair.sign returns a plain Uint8Array in stellar-sdk 17.
      return encode(Buffer.from(kp.sign(Buffer.from(hashHex, "hex"))));
    },
  };
}

async function codeOf(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    return isPeraError(e) ? e.code : `not a PeraError: ${String(e)}`;
  }
  return "resolved";
}

describe("createPrivyStellarSigner (auto)", () => {
  it("signs the hash of the checked preimage once and returns a verifiable signature", async () => {
    const privy = standIn();
    const signer = createPrivyStellarSigner({ address: owner, guard, rawSign: privy.rawSign });
    const p = preimage();
    const out = await signer.signAuthEntry(p, { address: owner });
    expect(privy.calls).toEqual([sha(p).toString("hex")]);
    expect(out.signerAddress).toBe(owner);
    expect(ownerKp.verify(sha(p), Buffer.from(out.signedAuthEntry, "base64"))).toBe(true);
    expect(await codeOf(signer.signAuthEntry(p))).toBe("x402_signature_limit");
    expect(privy.calls).toHaveLength(1);
  });

  it.each([
    ["0x-prefixed hex", (s: Buffer) => `0x${s.toString("hex")}`],
    ["bytes", (s: Buffer) => new Uint8Array(s)],
  ])("accepts %s from raw sign", async (_n, encode) => {
    const signer = createPrivyStellarSigner({ address: owner, guard, rawSign: standIn(ownerKp, encode).rawSign });
    const out = await signer.signAuthEntry(preimage());
    expect(Buffer.from(out.signedAuthEntry, "base64")).toHaveLength(64);
  });

  it("refuses a signature that is not the owner's", async () => {
    const signer = createPrivyStellarSigner({ address: owner, guard, rawSign: standIn(Keypair.random()).rawSign });
    expect(await codeOf(signer.signAuthEntry(preimage()))).toBe("x402_signature_invalid");
    const short = createPrivyStellarSigner({ address: owner, guard, rawSign: async () => "abcd" });
    expect(await codeOf(short.signAuthEntry(preimage()))).toBe("x402_signature_invalid");
  });

  it("never calls raw sign when the guard refuses", async () => {
    const privy = standIn();
    const signer = createPrivyStellarSigner({ address: owner, guard, rawSign: privy.rawSign });
    expect(await codeOf(signer.signAuthEntry(preimage({ amount: 250001n })))).toBe("x402_guard");
    expect(await codeOf(signer.signAuthEntry(preimage({ expiration: 2001 })))).toBe("x402_guard");
    expect(await codeOf(signer.signAuthEntry(preimage(), { address: payTo }))).toBe("x402_guard");
    expect(privy.calls).toHaveLength(0);
  });

  it("ignores an owner smuggled into the guard", async () => {
    const privy = standIn();
    const sneaky = { ...guard, owner: payTo } as SignerGuard;
    const signer = createPrivyStellarSigner({ address: owner, guard: sneaky, rawSign: privy.rawSign });
    await signer.signAuthEntry(preimage());
    expect(privy.calls).toHaveLength(1);
  });

  it("needs a G address and a guard", () => {
    expect(() => createPrivyStellarSigner({ address: USDC.sac, guard, rawSign: standIn().rawSign })).toThrow(/G address/);
    expect(() => createPrivyStellarSigner({ address: owner, guard: null as never, rawSign: standIn().rawSign })).toThrow(/guard/);
  });
});

describe("createOwnerStellarSigner (ask)", () => {
  it("parks the checked preimage until the owner's signature arrives", async () => {
    const signer = createOwnerStellarSigner({ address: owner, guard });
    const p = preimage();
    const signing = signer.signAuthEntry(p, { address: owner });
    const req = await signer.nextSigningRequest();
    expect(req).toEqual({ kind: "auth_entry", preimageXdr: p, hashHex: sha(p).toString("hex"), signatureExpirationLedger: 1990, nonce: "9" });

    const wrong = Keypair.random().sign(Buffer.from(req.hashHex, "hex"));
    expect(() => signer.provideSignature(wrong)).toThrow(/does not verify/);
    expect(() => signer.provideSignature("zz")).toThrow(/64 bytes/);

    const sig = Buffer.from(ownerKp.sign(Buffer.from(req.hashHex, "hex")));
    signer.provideSignature(`0x${sig.toString("hex")}`);
    const out = await signing;
    expect(Buffer.from(out.signedAuthEntry, "base64").equals(sig)).toBe(true);
    expect(out.signerAddress).toBe(owner);
    expect(() => signer.provideSignature(sig)).toThrow(/No authorization is waiting/);
    expect(await codeOf(signer.signAuthEntry(p))).toBe("x402_signature_limit");
  });

  it("fails with signature_timeout when the window passes", async () => {
    const signer = createOwnerStellarSigner({ address: owner, guard, signatureTimeoutMs: 30 });
    const signing = signer.signAuthEntry(preimage());
    await signer.nextSigningRequest();
    expect(await codeOf(signing)).toBe("signature_timeout");
    expect(() => signer.provideSignature(ownerKp.sign(sha(preimage())))).toThrow(/No authorization is waiting/);
  });

  it("can be cancelled before or while waiting", async () => {
    const early = createOwnerStellarSigner({ address: owner, guard });
    early.cancel();
    expect(await codeOf(early.nextSigningRequest())).toBe("signature_cancelled");
    expect(await codeOf(early.signAuthEntry(preimage()))).toBe("signature_cancelled");

    const late = createOwnerStellarSigner({ address: owner, guard });
    const signing = late.signAuthEntry(preimage());
    await late.nextSigningRequest();
    late.cancel(new Error("owner rejected"));
    expect(await codeOf(signing)).toBe("signature_cancelled");
  });

  it("tells the waiting side right away when the guard refuses", async () => {
    const signer = createOwnerStellarSigner({ address: owner, guard });
    const signing = signer.signAuthEntry(preimage({ amount: 1n }));
    expect(await codeOf(signing)).toBe("x402_guard");
    expect(await codeOf(signer.nextSigningRequest())).toBe("x402_guard");
  });
});

describe("createGuardedStellarSigner", () => {
  it("hands the checked entry (preimage, hash, expiration) to sign and verifies the result", async () => {
    const seen: { preimageXdr: string; hashHex: string; expiration: number }[] = [];
    const signer = createGuardedStellarSigner({
      address: owner,
      guard,
      sign: async (entry) => {
        seen.push({ preimageXdr: entry.preimageXdr, hashHex: entry.hashHex, expiration: entry.signatureExpirationLedger });
        return ownerKp.sign(entry.hash);
      },
    });
    const p = preimage();
    const out = await signer.signAuthEntry(p, { address: owner });
    expect(seen).toEqual([{ preimageXdr: p, hashHex: sha(p).toString("hex"), expiration: 1990 }]);
    expect(out.signerAddress).toBe(owner);
    expect(await codeOf(signer.signAuthEntry(p))).toBe("x402_signature_limit");
  });

  it("never calls sign for a preimage the guard refuses", async () => {
    let calls = 0;
    const signer = createGuardedStellarSigner({ address: owner, guard, sign: async (entry) => (calls++, ownerKp.sign(entry.hash)) });
    expect(await codeOf(signer.signAuthEntry(preimage({ amount: 250001n })))).toBe("x402_guard");
    expect(calls).toBe(0);
  });

  it("rejects a signature by another key", async () => {
    const other = Keypair.random();
    const signer = createGuardedStellarSigner({ address: owner, guard, sign: async (entry) => other.sign(entry.hash) });
    expect(await codeOf(signer.signAuthEntry(preimage()))).toBe("x402_signature_invalid");
  });
});
