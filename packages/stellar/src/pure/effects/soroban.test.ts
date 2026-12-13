import { Address, Asset, hash, Operation, StrKey, xdr } from "@stellar/stellar-sdk";
import { NETWORK_PASSPHRASE, USDC, XLM_SAC } from "@pera/core/constants";
import { describe, expect, it } from "vitest";
import {
  addr,
  ALICE,
  BOB,
  buildTx,
  byAddress,
  byAddressV2,
  byDelegates,
  bySourceAccount,
  call,
  contract,
  decode,
  i128,
  invoke,
  OWNER,
  ROUTER,
  simulation,
  sym,
  TOKEN,
  u32,
} from "./test-helpers";

const transfer = (asset: string, from: string, to: string, amount: number) => call(asset, "transfer", [addr(from), addr(to), i128(amount)]);
const treeFlow = (asset: string, amount: string, counterparty: string, verifiedSac = true) => ({ asset, amount, counterparty, source: "auth_tree", verifiedSac });
const NOT_SIMULATED = "the Soroban transaction was not simulated: flows come from its authorization trees only";

describe("decodeTransaction: Soroban without a simulation", () => {
  it("reads an unassembled SAC transfer from its root call and stays not fully decoded", () => {
    const e = decode(buildTx(OWNER, [invoke(XLM_SAC, "transfer", [addr(OWNER), addr(ALICE), i128(5)])]));
    expect(e).toMatchObject({ soroban: true, hostFunction: "invokeContract", simulated: false, simulatedFee: null, declaredFee: "100", fullyDecoded: false, contracts: [XLM_SAC] });
    expect(e.calls).toEqual([{ contract: XLM_SAC, fn: "transfer", args: [OWNER, ALICE, "5"], root: true, authorizedByOwner: true, depth: 0 }]);
    expect(e.outflows).toEqual([treeFlow(XLM_SAC, "5", ALICE)]);
    expect(e.notes).toEqual([NOT_SIMULATED]);
    expect(e.ops[0]).toEqual({
      index: 0,
      type: "invokeHostFunction",
      source: null,
      details: { hostFunction: "invokeContract", contract: XLM_SAC, function: "transfer", args: [OWNER, ALICE, "5"], auth: [] },
    });
  });

  it("walks nested owner auth trees: every node is a call, token calls are flows", () => {
    const tree = call(ROUTER, "swap", [addr(OWNER), i128(10)], [
      transfer(XLM_SAC, OWNER, BOB, 10),
      call(contract(11), "hop", [sym("x")], [call(USDC.sac, "approve", [addr(OWNER), addr(ROUTER), i128(3), u32(500)]), call(USDC.sac, "burn", [addr(OWNER), i128(2)])]),
    ]);
    const e = decode(buildTx(ALICE, [invoke(ROUTER, "swap", [addr(OWNER), i128(10)], [byAddress(OWNER, 900, tree)])]));
    expect(e.calls.map(({ contract: c, fn, root, authorizedByOwner, depth }) => ({ c, fn, root, authorizedByOwner, depth }))).toEqual([
      { c: ROUTER, fn: "swap", root: true, authorizedByOwner: false, depth: 0 },
      { c: ROUTER, fn: "swap", root: false, authorizedByOwner: true, depth: 0 },
      { c: XLM_SAC, fn: "transfer", root: false, authorizedByOwner: true, depth: 1 },
      { c: contract(11), fn: "hop", root: false, authorizedByOwner: true, depth: 1 },
      { c: USDC.sac, fn: "approve", root: false, authorizedByOwner: true, depth: 2 },
      { c: USDC.sac, fn: "burn", root: false, authorizedByOwner: true, depth: 2 },
    ]);
    expect(e.calls[4]?.args).toEqual([OWNER, ROUTER, "3", 500]);
    expect(e.outflows).toEqual([treeFlow(XLM_SAC, "10", BOB), treeFlow(USDC.sac, "2", "burn")]);
    expect(e.allowances).toEqual([{ asset: USDC.sac, spender: ROUTER, amount: "3", expirationLedger: 500, source: "auth_tree", verifiedSac: true }]);
    expect(e.authExpirations).toEqual([900]);
    expect(e.contracts).toEqual([ROUTER, USDC.sac, XLM_SAC, contract(11)].sort());
    expect(e.ops[0]?.details["auth"]).toEqual([{ credentials: "address", address: OWNER, signatureExpirationLedger: 900 }]);
    expect(e.notes).toEqual([NOT_SIMULATED]);
  });

  it("does not read flows from trees other accounts sign", () => {
    const e = decode(buildTx(OWNER, [invoke(ROUTER, "pay", [], [byAddress(ALICE, 50, transfer(XLM_SAC, ALICE, OWNER, 4)), byAddress(BOB, 60, transfer(XLM_SAC, OWNER, BOB, 4))])]));
    expect(e.calls.filter((c) => !c.root).map((c) => c.authorizedByOwner)).toEqual([false, false]);
    expect(e.outflows).toEqual([]);
    expect(e.authExpirations).toEqual([]);
    expect(e.calls[0]?.authorizedByOwner).toBe(true);
  });

  it("counts source-account credentials as the owner's when it is the operation or transaction source", () => {
    const tree = transfer(XLM_SAC, OWNER, ALICE, 1);
    const byOwner = (txSource: string, opSource?: string) => decode(buildTx(txSource, [invoke(ROUTER, "go", [], [bySourceAccount(tree)], opSource)]));
    for (const e of [byOwner(OWNER), byOwner(ALICE, OWNER), byOwner(OWNER, ALICE)]) {
      expect(e.calls.map((c) => c.authorizedByOwner)).toEqual([true, true]);
      expect(e.outflows).toEqual([treeFlow(XLM_SAC, "1", ALICE)]);
      expect(e.authExpirations).toEqual([]);
    }
    const other = byOwner(ALICE, BOB);
    expect(other.calls.map((c) => c.authorizedByOwner)).toEqual([false, false]);
    expect(other.outflows).toEqual([]);
    expect(other.ops[0]?.source).toBe(BOB);
    expect(other.ops[0]?.details["auth"]).toEqual([{ credentials: "sourceAccount", address: BOB, signatureExpirationLedger: null }]);
  });

  it("reads CAP-71 credentials: V2 addresses and delegates", () => {
    const tree = transfer(XLM_SAC, OWNER, ALICE, 1);
    const v2 = decode(buildTx(ALICE, [invoke(ROUTER, "go", [], [byAddressV2(OWNER, 77, tree)])]));
    expect(v2.calls[1]?.authorizedByOwner).toBe(true);
    expect(v2.authExpirations).toEqual([77]);
    expect(v2.outflows).toEqual([treeFlow(XLM_SAC, "1", ALICE)]);
    expect(v2.ops[0]?.details["auth"]).toEqual([{ credentials: "addressV2", address: OWNER, signatureExpirationLedger: 77 }]);

    const ownEntry = decode(buildTx(ALICE, [invoke(ROUTER, "go", [], [byDelegates(OWNER, 88, BOB, null, tree)])]));
    expect(ownEntry.calls[1]?.authorizedByOwner).toBe(true);
    expect(ownEntry.authExpirations).toEqual([88]);
    expect(ownEntry.notes).toEqual([NOT_SIMULATED]);

    // The owner as a nested delegate vouches for ALICE's tree: counted as owner-authorized, not decoded.
    const delegate = decode(buildTx(ALICE, [invoke(ROUTER, "go", [], [byDelegates(ALICE, 99, BOB, OWNER, transfer(XLM_SAC, ALICE, BOB, 1))])]), simulation());
    expect(delegate.calls[1]?.authorizedByOwner).toBe(true);
    expect(delegate.authExpirations).toEqual([99]);
    expect(delegate.fullyDecoded).toBe(false);
    expect(delegate.notes).toEqual([`the owner signs as a delegate of ${ALICE}: that authorization is not decoded`]);

    const unrelated = decode(buildTx(ALICE, [invoke(ROUTER, "go", [], [byDelegates(ALICE, 99, BOB, null, tree)])]), simulation());
    expect(unrelated.calls[1]?.authorizedByOwner).toBe(false);
    expect(unrelated.fullyDecoded).toBe(true);
  });

  it("flags owner-authorized calls whose arguments cannot be decoded", () => {
    const e = decode(buildTx(ALICE, [invoke(ROUTER, "go", [], [byAddress(OWNER, 5, call(TOKEN, "f", [xdr.ScVal.scvLedgerKeyContractInstance()]))])]), simulation());
    expect(e.calls[1]?.args).toEqual(["ledger_key_contract_instance"]);
    expect(e.fullyDecoded).toBe(false);
    expect(e.notes).toContain(`the owner would authorize ${TOKEN}.f with arguments that cannot be decoded`);

    const root = decode(buildTx(OWNER, [invoke(TOKEN, "f", [xdr.ScVal.scvLedgerKeyNonce(new xdr.ScNonceKey({ nonce: 1n }))])]), simulation());
    expect(root.notes).toEqual([`the owner would invoke ${TOKEN}.f with arguments that cannot be decoded`]);

    // Someone else's call: shown, but not the owner's concern.
    const other = decode(buildTx(ALICE, [invoke(TOKEN, "f", [xdr.ScVal.scvLedgerKeyContractInstance()])]), simulation());
    expect(other.fullyDecoded).toBe(true);
  });

  it("flags a token call that names the owner but does not fit the interface", () => {
    const e = decode(buildTx(ALICE, [invoke(ROUTER, "go", [], [byAddress(OWNER, 5, call(XLM_SAC, "transfer", [addr(OWNER), addr(ALICE)]))])]), simulation());
    expect(e.fullyDecoded).toBe(false);
    expect(e.notes).toEqual([`${XLM_SAC}.transfer names the owner as sender but its arguments do not match the token interface`]);
  });

  it("marks auth-tree outflows of contracts outside the registry as unverified", () => {
    const e = decode(buildTx(OWNER, [invoke(TOKEN, "transfer", [addr(OWNER), addr(ALICE), i128(9)])]));
    expect(e.outflows).toEqual([treeFlow(TOKEN, "9", ALICE, false)]);
    expect(e.notes).toContain(`9 of ${TOKEN} would leave the owner through a contract not verified as a Stellar Asset Contract`);
  });

  it("shows contract creation as a constructor call on the derived contract id", () => {
    const usdc = new Asset(USDC.code, USDC.issuer);
    const sac = decode(buildTx(OWNER, [Operation.createStellarAssetContract({ asset: usdc })]));
    expect(sac.hostFunction).toBe("createContract");
    // Asset.contractId derives the same id independently.
    expect(sac.calls).toEqual([{ contract: usdc.contractId(NETWORK_PASSPHRASE), fn: "__constructor", args: [], root: true, authorizedByOwner: true, depth: 0 }]);
    expect(sac.ops[0]?.details).toMatchObject({ hostFunction: "createContract", contract: USDC.sac, fromAsset: { contractId: USDC.sac, code: "USDC", issuer: USDC.issuer }, executable: { type: "stellarAsset" } });

    const custom = (salt: number) =>
      decode(
        buildTx(OWNER, [
          Operation.createCustomContract({ address: new Address(OWNER), wasmHash: new Uint8Array(32).fill(5), salt: new Uint8Array(32).fill(salt), constructorArgs: [u32(1), addr(ALICE)] }),
        ]),
      );
    const a = custom(6);
    expect(a.hostFunction).toBe("createContractV2");
    expect(a.calls[0]).toMatchObject({ fn: "__constructor", args: [1, ALICE], root: true });
    expect(StrKey.isValidContract(a.calls[0]?.contract ?? "")).toBe(true);
    expect(a.calls[0]?.contract).not.toBe(custom(7).calls[0]?.contract);
    expect(a.ops[0]?.details).toMatchObject({ deployer: OWNER, salt: `0x${"06".repeat(32)}`, executable: { type: "wasm", wasmHash: `0x${"05".repeat(32)}` }, constructorArgs: [1, ALICE] });
  });

  it("describes a wasm upload, which invokes nothing", () => {
    const wasm = new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]);
    const e = decode(buildTx(OWNER, [Operation.uploadContractWasm({ wasm })]));
    expect(e.hostFunction).toBe("uploadContractWasm");
    expect(e.calls).toEqual([]);
    expect(e.ops[0]?.details).toEqual({ hostFunction: "uploadContractWasm", wasmHash: `0x${xdr.encodeBytes(hash(wasm), "hex")}`, wasmBytes: 8, auth: [] });
  });

  it("reads create-contract nodes in auth trees", () => {
    const preimage = xdr.ContractIdPreimage.contractIdPreimageFromAddress(new xdr.ContractIdPreimageFromAddress({ address: new Address(OWNER).toScAddress(), salt: new Uint8Array(32).fill(6) }));
    const executable = xdr.ContractExecutable.contractExecutableWasm(new Uint8Array(32).fill(5));
    const node = new xdr.SorobanAuthorizedInvocation({
      function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeCreateContractV2HostFn(new xdr.CreateContractArgsV2({ contractIdPreimage: preimage, executable, constructorArgs: [u32(1), addr(ALICE)] })),
      subInvocations: [],
    });
    const deployed = decode(
      buildTx(OWNER, [Operation.createCustomContract({ address: new Address(OWNER), wasmHash: new Uint8Array(32).fill(5), salt: new Uint8Array(32).fill(6), constructorArgs: [u32(1), addr(ALICE)] })]),
    ).calls[0]?.contract;
    const e = decode(buildTx(ALICE, [invoke(ROUTER, "deploy", [], [byAddress(OWNER, 3, node)])]));
    expect(e.calls[1]).toEqual({ contract: deployed, fn: "__constructor", args: [1, ALICE], root: false, authorizedByOwner: true, depth: 0 });
  });
});
