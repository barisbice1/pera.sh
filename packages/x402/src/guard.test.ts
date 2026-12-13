import { createHash } from "node:crypto";
import { USDC, XLM_SAC, isPeraError } from "@pera/core";
import { Address, Keypair, Networks, hash, nativeToScVal, xdr } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import { guardAuthEntryPreimage, type AuthEntryExpectation } from "./guard";

const owner = Keypair.random().publicKey();
const payTo = Keypair.random().publicKey();
const stranger = Keypair.random().publicKey();
const expect_: AuthEntryExpectation = { owner, payTo, amount: "100000", asset: USDC.sac, maxLedger: 1120 };

const addr = (a: string) => nativeToScVal(a, { type: "address" });

interface Spec {
  arm?: "legacy" | "withAddress";
  passphrase?: string;
  contract?: string;
  fn?: string;
  args?: xdr.ScVal[];
  sub?: xdr.SorobanAuthorizedInvocation[];
  expiration?: number;
  bound?: string;
  fnType?: "contract" | "create";
}

function invocation(s: Spec): xdr.SorobanAuthorizedInvocation {
  const args = s.args ?? [addr(owner), addr(payTo), nativeToScVal(100000n, { type: "i128" })];
  const fn =
    s.fnType === "create"
      ? xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeCreateContractHostFn(
          new xdr.CreateContractArgs({
            contractIdPreimage: xdr.ContractIdPreimage.contractIdPreimageFromAddress(
              new xdr.ContractIdPreimageFromAddress({ address: Address.fromString(owner).toScAddress(), salt: new Uint8Array(32) }),
            ),
            executable: xdr.ContractExecutable.contractExecutableStellarAsset(),
          }),
        )
      : xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
          new xdr.InvokeContractArgs({ contractAddress: Address.fromString(s.contract ?? USDC.sac).toScAddress(), functionName: s.fn ?? "transfer", args }),
        );
  return new xdr.SorobanAuthorizedInvocation({ function: fn, subInvocations: s.sub ?? [] });
}

function preimage(s: Spec = {}): string {
  const common = { networkId: hash(s.passphrase ?? Networks.TESTNET), nonce: 42n, signatureExpirationLedger: s.expiration ?? 1012, invocation: invocation(s) };
  const p =
    s.arm === "legacy"
      ? xdr.HashIdPreimage.envelopeTypeSorobanAuthorization(new xdr.HashIdPreimageSorobanAuthorization(common))
      : xdr.HashIdPreimage.envelopeTypeSorobanAuthorizationWithAddress(
          new xdr.HashIdPreimageSorobanAuthorizationWithAddress({ ...common, address: Address.fromString(s.bound ?? owner).toScAddress() }),
        );
  return p.toXdr("base64");
}

function check(p: string, e: AuthEntryExpectation = expect_): string {
  try {
    guardAuthEntryPreimage(p, e);
  } catch (err) {
    if (isPeraError(err) && err.code === "x402_guard") return String(err.details?.check);
    throw err;
  }
  return "passed";
}

describe("guardAuthEntryPreimage", () => {
  it.each([["withAddress" as const], ["legacy" as const]])("accepts the exact transfer (%s arm) and hashes the preimage bytes", (arm) => {
    const p = preimage({ arm });
    const g = guardAuthEntryPreimage(p, expect_);
    const sha = createHash("sha256").update(Buffer.from(p, "base64")).digest("hex");
    expect(g.hashHex).toBe(sha);
    expect(Buffer.from(g.hash).toString("hex")).toBe(sha);
    expect(g).toMatchObject({ arm: arm === "legacy" ? "sorobanAuthorization" : "sorobanAuthorizationWithAddress", signatureExpirationLedger: 1012, nonce: 42n, preimageXdr: p });
  });

  it("accepts an expiration equal to maxLedger and a contract payee", () => {
    expect(check(preimage({ expiration: 1120 }))).toBe("passed");
    expect(check(preimage({ args: [addr(owner), addr(XLM_SAC), nativeToScVal(100000n, { type: "i128" })] }), { ...expect_, payTo: XLM_SAC })).toBe("passed");
  });

  it.each<[string, Spec, string]>([
    ["mainnet network id", { passphrase: Networks.PUBLIC }, "network"],
    ["futurenet network id", { passphrase: Networks.FUTURENET }, "network"],
    ["late expiry", { expiration: 1121 }, "expiration"],
    ["another contract", { contract: XLM_SAC }, "contract"],
    ["approve instead of transfer", { fn: "approve" }, "function_name"],
    ["transfer_from", { fn: "transfer_from" }, "function_name"],
    ["a different amount", { args: [addr(owner), addr(payTo), nativeToScVal(100001n, { type: "i128" })] }, "amount"],
    ["a negative amount", { args: [addr(owner), addr(payTo), nativeToScVal(-100000n, { type: "i128" })] }, "amount"],
    ["an amount above 2^64", { args: [addr(owner), addr(payTo), nativeToScVal((1n << 64n) + 100000n, { type: "i128" })] }, "amount"],
    ["an i64 amount", { args: [addr(owner), addr(payTo), nativeToScVal(100000n, { type: "i64" })] }, "amount"],
    ["a u128 amount", { args: [addr(owner), addr(payTo), nativeToScVal(100000n, { type: "u128" })] }, "amount"],
    ["another payee", { args: [addr(owner), addr(stranger), nativeToScVal(100000n, { type: "i128" })] }, "to"],
    ["another sender", { args: [addr(stranger), addr(payTo), nativeToScVal(100000n, { type: "i128" })] }, "from"],
    ["a contract sender", { args: [addr(XLM_SAC), addr(payTo), nativeToScVal(100000n, { type: "i128" })] }, "from"],
    ["a string payee", { args: [addr(owner), nativeToScVal(payTo, { type: "string" }), nativeToScVal(100000n, { type: "i128" })] }, "to"],
    ["four arguments", { args: [addr(owner), addr(payTo), nativeToScVal(100000n, { type: "i128" }), nativeToScVal(1, { type: "u32" })] }, "args"],
    ["two arguments", { args: [addr(owner), addr(payTo)] }, "args"],
    ["a sub-invocation", { sub: [invocation({ fn: "approve" })] }, "sub_invocations"],
    ["a nested transfer", { sub: [invocation({})] }, "sub_invocations"],
    ["a create-contract authorization", { fnType: "create" }, "function_type"],
    ["an address-bound preimage for someone else", { bound: stranger }, "address"],
    ["an address-bound preimage for a contract", { bound: XLM_SAC }, "address"],
  ])("refuses %s", (_name, spec, failed) => {
    expect(check(preimage(spec))).toBe(failed);
  });

  it("refuses the legacy arm with the same mistakes", () => {
    expect(check(preimage({ arm: "legacy", passphrase: Networks.PUBLIC }))).toBe("network");
    expect(check(preimage({ arm: "legacy", sub: [invocation({})] }))).toBe("sub_invocations");
    expect(check(preimage({ arm: "legacy", expiration: 5000 }))).toBe("expiration");
  });

  it("refuses preimages that are not Soroban authorizations", () => {
    const kp = Keypair.random();
    const opId = xdr.HashIdPreimage.envelopeTypeOpId(
      new xdr.HashIdPreimageOperationId({ sourceAccount: xdr.PublicKey.publicKeyTypeEd25519(kp.rawPublicKey()), seqNum: 1n, opNum: 0 }),
    );
    const contractId = xdr.HashIdPreimage.envelopeTypeContractId(
      new xdr.HashIdPreimageContractId({
        networkId: hash(Networks.TESTNET),
        contractIdPreimage: xdr.ContractIdPreimage.contractIdPreimageFromAddress(
          new xdr.ContractIdPreimageFromAddress({ address: Address.fromString(owner).toScAddress(), salt: new Uint8Array(32) }),
        ),
      }),
    );
    expect(check(opId.toXdr("base64"))).toBe("preimage_type");
    expect(check(contractId.toXdr("base64"))).toBe("preimage_type");
  });

  it("refuses bytes that do not decode to exactly one canonical preimage", () => {
    const p = preimage();
    expect(check("")).toBe("decode");
    expect(check("not base64 at all")).toBe("decode");
    expect(check(Buffer.from("hello").toString("base64"))).toBe("decode");
    expect(check(Buffer.concat([Buffer.from(p, "base64"), Buffer.alloc(4)]).toString("base64"))).toBe("decode");
    expect(check(p.replace(/=+$/, ""))).toBe(p.endsWith("=") ? "decode" : "passed");
    expect(check("A".repeat(10_000))).toBe("decode");
  });

  it("refuses a bad expectation before looking at the preimage", () => {
    expect(check(preimage(), { ...expect_, owner: XLM_SAC })).toBe("expectation");
    expect(check(preimage(), { ...expect_, amount: "0" })).toBe("expectation");
    expect(check(preimage(), { ...expect_, amount: "1e5" })).toBe("expectation");
    expect(check(preimage(), { ...expect_, asset: owner })).toBe("expectation");
    expect(check(preimage(), { ...expect_, maxLedger: 0 })).toBe("expectation");
    expect(check(preimage(), { ...expect_, payTo: "GABC" })).toBe("expectation");
  });
});
