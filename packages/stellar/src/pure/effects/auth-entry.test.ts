import { Address, xdr } from "@stellar/stellar-sdk";
import { USDC, XLM_SAC } from "@pera/core/constants";
import { describe, expect, it } from "vitest";
import { decodeAuthEntry, decodeMessage } from "./index";
import { addr, ALICE, assertJsonSafe, BOB, byAddress, byAddressV2, byDelegates, bySourceAccount, call, contract, i128, OWNER, registry, ROUTER, TOKEN, u32 } from "./test-helpers";

const decode = (entry: xdr.SorobanAuthorizationEntry, owner = OWNER) => assertJsonSafe(decodeAuthEntry(entry.toXdr("base64"), { owner, registry }));
const swapTree = () =>
  call(ROUTER, "swap", [addr(OWNER), i128(10)], [
    call(XLM_SAC, "transfer", [addr(OWNER), addr(BOB), i128(10)]),
    call(USDC.sac, "burn", [addr(OWNER), i128(2)]),
    call(XLM_SAC, "approve", [addr(OWNER), addr(ROUTER), i128(3), u32(4000)]),
    call(XLM_SAC, "transfer", [addr(ALICE), addr(OWNER), i128(1)]),
  ]);

describe("decodeAuthEntry", () => {
  it("reads the owner's tree statically: transfers and burns out, approvals as allowances", () => {
    const e = decode(byAddress(OWNER, 555, swapTree()));
    expect(e).toMatchObject({
      kind: "auth_entry",
      network: "stellar:testnet",
      source: OWNER,
      feeSource: null,
      ops: [],
      soroban: false,
      hostFunction: null,
      declaredFee: null,
      simulatedFee: null,
      timeBounds: null,
      simulated: false,
      inflows: [],
      dataWrites: [],
      message: null,
      authExpirations: [555],
      fullyDecoded: true,
      notes: [],
    });
    expect(e.outflows).toEqual([
      { asset: XLM_SAC, amount: "10", counterparty: BOB, source: "auth_tree", verifiedSac: true },
      { asset: USDC.sac, amount: "2", counterparty: "burn", source: "auth_tree", verifiedSac: true },
    ]);
    expect(e.allowances).toEqual([{ asset: XLM_SAC, spender: ROUTER, amount: "3", expirationLedger: 4000, source: "auth_tree", verifiedSac: true }]);
    expect(e.calls.map((c) => [c.contract, c.fn, c.depth, c.root, c.authorizedByOwner])).toEqual([
      [ROUTER, "swap", 0, false, true],
      [XLM_SAC, "transfer", 1, false, true],
      [USDC.sac, "burn", 1, false, true],
      [XLM_SAC, "approve", 1, false, true],
      [XLM_SAC, "transfer", 1, false, true],
    ]);
    expect(e.contracts).toEqual([ROUTER, USDC.sac, XLM_SAC].sort());
  });

  it("verifies SACs against the registry only", () => {
    const e = decode(byAddressV2(OWNER, 1, call(TOKEN, "transfer", [addr(OWNER), addr(BOB), i128(4)])));
    expect(e.outflows).toEqual([{ asset: TOKEN, amount: "4", counterparty: BOB, source: "auth_tree", verifiedSac: false }]);
    expect(e.fullyDecoded).toBe(false);

    // A registry entry whose id is not that asset's SAC does not vouch for it.
    const misconfigured = { ...registry, sacAssets: { ...registry.sacAssets, [TOKEN]: "native" } };
    const m = decodeAuthEntry(byAddress(OWNER, 1, call(TOKEN, "transfer", [addr(OWNER), addr(BOB), i128(4)])).toXdr("base64"), { owner: OWNER, registry: misconfigured });
    expect(m.outflows[0]?.verifiedSac).toBe(false);
  });

  it("reads another address's entry without owner flows", () => {
    const e = decode(byAddress(ALICE, 77, swapTree()));
    expect(e.source).toBe(ALICE);
    expect(e.calls.every((c) => !c.authorizedByOwner)).toBe(true);
    expect(e.outflows).toEqual([]);
    expect(e.allowances).toEqual([]);
    expect(e.authExpirations).toEqual([77]);
  });

  it("needs address credentials", () => {
    const e = decode(bySourceAccount(swapTree()));
    expect(e).toMatchObject({ source: null, authExpirations: [], outflows: [], fullyDecoded: false });
    expect(e.notes).toEqual(["the auth entry uses source-account credentials: it is only valid inside a transaction and names no signer"]);
  });

  it("does not decode a tree the owner only signs as a delegate", () => {
    const e = decode(byDelegates(ALICE, 12, OWNER, null, call(XLM_SAC, "transfer", [addr(ALICE), addr(BOB), i128(1)])));
    expect(e.source).toBe(ALICE);
    expect(e.calls[0]?.authorizedByOwner).toBe(true);
    expect(e.fullyDecoded).toBe(false);
    expect(e.notes).toEqual([`the owner signs as a delegate of ${ALICE}: that authorization is not decoded`]);
  });

  it("reads a create-contract node as a constructor call", () => {
    const preimage = xdr.ContractIdPreimage.contractIdPreimageFromAddress(new xdr.ContractIdPreimageFromAddress({ address: new Address(OWNER).toScAddress(), salt: new Uint8Array(32) }));
    const node = new xdr.SorobanAuthorizedInvocation({
      function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeCreateContractHostFn(
        new xdr.CreateContractArgs({ contractIdPreimage: preimage, executable: xdr.ContractExecutable.contractExecutableWasm(new Uint8Array(32).fill(1)) }),
      ),
      subInvocations: [call(contract(50), "init", [])],
    });
    const e = decode(byAddress(OWNER, 3, node));
    expect(e.calls[0]).toMatchObject({ fn: "__constructor", args: [], depth: 0, authorizedByOwner: true });
    expect(e.calls[1]).toMatchObject({ contract: contract(50), fn: "init", depth: 1 });
  });

  it("rejects malformed input", () => {
    expect(() => decodeAuthEntry("AAAA", { owner: OWNER, registry })).toThrow(expect.objectContaining({ code: "invalid_xdr" }));
    expect(() => decode(byAddress(OWNER, 1, swapTree()), "nope")).toThrow(expect.objectContaining({ code: "invalid_owner" }));
  });
});

describe("decodeMessage", () => {
  it("moves nothing", () => {
    expect(decodeMessage("hello", { owner: OWNER, registry })).toEqual({
      kind: "message",
      network: "stellar:testnet",
      source: null,
      feeSource: null,
      ops: [],
      soroban: false,
      hostFunction: null,
      declaredFee: null,
      simulatedFee: null,
      timeBounds: null,
      preconditions: [],
      simulated: false,
      outflows: [],
      inflows: [],
      allowances: [],
      calls: [],
      authExpirations: [],
      dataWrites: [],
      message: "hello",
      contracts: [],
      fullyDecoded: true,
      notes: [],
    });
  });

  it("still checks the owner", () => {
    expect(() => decodeMessage("hello", { owner: "nope", registry })).toThrow(expect.objectContaining({ code: "invalid_owner" }));
  });
});
