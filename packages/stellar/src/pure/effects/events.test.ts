import { Account, nativeToScVal, rpc, SorobanDataBuilder, TransactionBuilder, xdr } from "@stellar/stellar-sdk";
import { NETWORK_PASSPHRASE, USDC, XLM_SAC } from "@pera/core/constants";
import { describe, expect, it } from "vitest";
import {
  addr,
  ALICE,
  BOB,
  buildTx,
  byAddress,
  bySourceAccount,
  call,
  contract,
  decode,
  event,
  failedSimulation,
  i128,
  instanceKey,
  invoke,
  muxed,
  OWNER,
  ROUTER,
  simulation,
  str,
  sym,
  TOKEN,
  u32,
} from "./test-helpers";

const USDC_ASSET = `${USDC.code}:${USDC.issuer}`;
const ADMIN = contract(20);
const sacTransfer = (asset: string, name: string, from: string, to: string, amount: number) => event(asset, [sym("transfer"), addr(from), addr(to), str(name)], i128(amount));
const flow = (asset: string, amount: string, counterparty: string, source: string, verifiedSac: boolean) => ({ asset, amount, counterparty, source, verifiedSac });
/** A transaction the owner sends; the simulation decides the flows. */
const ownerTx = (contractId = XLM_SAC, fn = "transfer", args: xdr.ScVal[] = [addr(OWNER), addr(ALICE), i128(5)], auth: xdr.SorobanAuthorizationEntry[] = []) =>
  buildTx(OWNER, [invoke(contractId, fn, args, auth)]);

describe("decodeTransaction: simulation events", () => {
  it("reads a verified SAC transfer out of the owner", () => {
    const e = decode(ownerTx(), simulation({ events: [sacTransfer(XLM_SAC, "native", OWNER, ALICE, 5)], minResourceFee: "4321" }));
    expect(e).toMatchObject({ simulated: true, simulatedFee: "4421", fullyDecoded: true, notes: [], inflows: [], allowances: [] });
    expect(e.outflows).toEqual([flow(XLM_SAC, "5", ALICE, "sac_event", true)]);
  });

  it("marks a SAC-shaped event from a contract that is not that asset's SAC as unverified", () => {
    const fake = decode(ownerTx(TOKEN), simulation({ events: [sacTransfer(TOKEN, "native", OWNER, ALICE, 5)] }));
    expect(fake.outflows).toEqual([flow(TOKEN, "5", ALICE, "sac_event", false)]);
    expect(fake.fullyDecoded).toBe(false);
    expect(fake.notes).toEqual([`5 of ${TOKEN} would leave the owner through a contract not verified as a Stellar Asset Contract`]);

    // The USDC SAC emitting an event that names XLM is not verified either.
    const mismatch = decode(ownerTx(USDC.sac), simulation({ events: [sacTransfer(USDC.sac, "native", OWNER, ALICE, 5)] }));
    expect(mismatch.outflows[0]?.verifiedSac).toBe(false);
    // Neither is an asset string that does not parse ("XLM:" would otherwise read as native).
    const bad = decode(ownerTx(XLM_SAC), simulation({ events: [sacTransfer(XLM_SAC, "XLM:", OWNER, ALICE, 5), sacTransfer(XLM_SAC, "native:x", OWNER, ALICE, 6)] }));
    expect(bad.outflows.map((f) => f.verifiedSac)).toEqual([false, false]);
  });

  it("keeps an inbound SEP-41 transfer fully decoded", () => {
    const e = decode(ownerTx(ROUTER, "swap", []), simulation({ events: [event(TOKEN, [sym("transfer"), addr(ALICE), addr(OWNER)], i128(9))] }));
    expect(e.inflows).toEqual([flow(TOKEN, "9", ALICE, "sep41_event", false)]);
    expect(e.outflows).toEqual([]);
    expect(e.fullyDecoded).toBe(true);
    expect(e.contracts).toEqual([ROUTER, TOKEN].sort());
  });

  it("reads transfer data as an i128 or a { amount, to_muxed_id } map", () => {
    const data = xdr.ScVal.scvMap([
      new xdr.ScMapEntry({ key: sym("amount"), val: i128(11) }),
      new xdr.ScMapEntry({ key: sym("to_muxed_id"), val: nativeToScVal(5n, { type: "u64" }) }),
    ]);
    const e = decode(ownerTx(ROUTER, "swap", []), simulation({ events: [event(TOKEN, [sym("transfer"), addr(ALICE), addr(OWNER)], data), event(XLM_SAC, [sym("transfer"), addr(ALICE), addr(OWNER), str("native")], data)] }));
    expect(e.inflows).toEqual([flow(TOKEN, "11", ALICE, "sep41_event", false), flow(XLM_SAC, "11", ALICE, "sac_event", true)]);
    expect(e.fullyDecoded).toBe(true);

    const extraKey = xdr.ScVal.scvMap([new xdr.ScMapEntry({ key: sym("amount"), val: i128(1) }), new xdr.ScMapEntry({ key: sym("memo"), val: u32(1) })]);
    const odd = decode(ownerTx(ROUTER, "swap", []), simulation({ events: [event(TOKEN, [sym("transfer"), addr(ALICE), addr(OWNER)], extraKey)] }));
    expect(odd.inflows).toEqual([]);
    expect(odd.fullyDecoded).toBe(false);
  });

  it("counts an outbound SEP-41 transfer as an unverified outflow", () => {
    const e = decode(ownerTx(TOKEN), simulation({ events: [event(TOKEN, [sym("transfer"), addr(OWNER), addr(ALICE)], i128(3))] }));
    expect(e.outflows).toEqual([flow(TOKEN, "3", ALICE, "sep41_event", false)]);
    expect(e.fullyDecoded).toBe(false);
  });

  it("reads approve events as allowances", () => {
    const data = xdr.ScVal.scvVec([i128(7), u32(1200)]);
    const e = decode(ownerTx(USDC.sac, "approve", []), simulation({ events: [event(USDC.sac, [sym("approve"), addr(OWNER), addr(ROUTER), str(USDC_ASSET)], data)] }));
    expect(e.allowances).toEqual([{ asset: USDC.sac, spender: ROUTER, amount: "7", expirationLedger: 1200, source: "sac_event", verifiedSac: true }]);
    expect(e.outflows).toEqual([]);
    expect(e.fullyDecoded).toBe(true);

    const sep41 = decode(ownerTx(TOKEN, "approve", []), simulation({ events: [event(TOKEN, [sym("approve"), addr(OWNER), addr(ROUTER)], data)] }));
    expect(sep41.allowances).toEqual([{ asset: TOKEN, spender: ROUTER, amount: "7", expirationLedger: 1200, source: "sep41_event", verifiedSac: false }]);
    expect(sep41.notes).toEqual([`the owner would approve ${ROUTER} on ${TOKEN}, a contract not verified as a Stellar Asset Contract`]);
  });

  it("reads mint, burn and clawback in both SAC topic layouts", () => {
    const e = decode(
      ownerTx(USDC.sac, "x", []),
      simulation({
        events: [
          event(USDC.sac, [sym("mint"), addr(OWNER), str(USDC_ASSET)], i128(1)),
          event(USDC.sac, [sym("mint"), addr(ADMIN), addr(OWNER), str(USDC_ASSET)], i128(2)),
          event(USDC.sac, [sym("burn"), addr(OWNER), str(USDC_ASSET)], i128(3)),
          event(USDC.sac, [sym("clawback"), addr(OWNER), str(USDC_ASSET)], i128(4)),
          event(USDC.sac, [sym("clawback"), addr(ADMIN), addr(OWNER), str(USDC_ASSET)], i128(5)),
          event(TOKEN, [sym("mint"), addr(ADMIN), addr(OWNER)], i128(6)),
          event(TOKEN, [sym("burn"), addr(ALICE)], i128(7)),
        ],
      }),
    );
    expect(e.inflows).toEqual([flow(USDC.sac, "1", "mint", "sac_event", true), flow(USDC.sac, "2", "mint", "sac_event", true), flow(TOKEN, "6", "mint", "sep41_event", false)]);
    expect(e.outflows).toEqual([flow(USDC.sac, "3", "burn", "sac_event", true), flow(USDC.sac, "4", "clawback", "sac_event", true), flow(USDC.sac, "5", "clawback", "sac_event", true)]);
    expect(e.fullyDecoded).toBe(true);
  });

  it("flags token-named events that match neither shape, whoever they involve", () => {
    const cases = [
      event(TOKEN, [sym("transfer"), addr(ALICE)], i128(1)),
      event(TOKEN, [sym("transfer"), addr(ALICE), addr(BOB)], u32(1)),
      event(TOKEN, [sym("approve"), addr(ALICE), addr(BOB)], i128(1)),
      event(TOKEN, [sym("clawback"), addr(ALICE)], i128(1)),
      event(TOKEN, [sym("burn"), sym("ALICE")], i128(1)),
      event(XLM_SAC, [sym("transfer"), addr(ALICE), addr(BOB), str("native")], i128(-1)),
    ];
    for (const ev of cases) {
      const e = decode(ownerTx(ROUTER, "swap", []), simulation({ events: [ev] }));
      expect(e.fullyDecoded).toBe(false);
      expect(e.notes[0]).toMatch(/matches neither the SAC nor the SEP-41 shape$/);
    }
  });

  it("ignores events of failed calls, diagnostics and other contract events", () => {
    const e = decode(
      ownerTx(ROUTER, "swap", []),
      simulation({
        events: [
          event(XLM_SAC, [sym("transfer"), addr(OWNER), addr(ALICE), str("native")], i128(5), { success: false }),
          event(ROUTER, [sym("fn_call"), addr(XLM_SAC), sym("transfer")], xdr.ScVal.scvVoid(), { type: "diagnostic" }),
          event(ROUTER, [sym("SoroswapRouter"), sym("swap")], xdr.ScVal.scvVoid()),
          event(contract(30), [sym("sync")], xdr.ScVal.scvVoid()),
        ],
      }),
    );
    expect(e.outflows).toEqual([]);
    expect(e.fullyDecoded).toBe(true);
    // Contract events, even of failed calls, still name the contracts involved.
    expect(e.contracts).toEqual([ROUTER, XLM_SAC, contract(30)].sort());
  });

  it("uses the simulation's auth entries when the transaction has none yet", () => {
    const tree = call(ROUTER, "swap", [addr(OWNER)], [call(XLM_SAC, "transfer", [addr(OWNER), addr(BOB), i128(10)])]);
    const e = decode(ownerTx(ROUTER, "swap", [addr(OWNER)]), simulation({ auth: [bySourceAccount(tree)], events: [sacTransfer(XLM_SAC, "native", OWNER, BOB, 10)] }));
    expect(e.calls.map((c) => [c.fn, c.root, c.authorizedByOwner, c.depth])).toEqual([
      ["swap", true, true, 0],
      ["swap", false, true, 0],
      ["transfer", false, true, 1],
    ]);
    expect(e.outflows).toEqual([flow(XLM_SAC, "10", BOB, "sac_event", true)]);
    expect(e.ops[0]?.details["auth"]).toEqual([]);
    expect(e.fullyDecoded).toBe(true);
  });

  it("requires owner-authorized token calls to show up in the events", () => {
    const entry = byAddress(OWNER, 0, call(XLM_SAC, "transfer", [addr(OWNER), addr(BOB), i128(10)]));
    const shown = decode(ownerTx(ROUTER, "go", [], [entry]), simulation({ events: [sacTransfer(XLM_SAC, "native", OWNER, BOB, 10)] }));
    expect(shown.outflows).toEqual([flow(XLM_SAC, "10", BOB, "sac_event", true)]);
    expect(shown.fullyDecoded).toBe(true);
    expect(shown.authExpirations).toEqual([0]);
    expect(shown.notes).toEqual(["an owner auth entry has no signature expiration yet (0): it is set when the entry is signed"]);

    // A signed entry the transaction does not use could be replayed elsewhere: keep its flow.
    const hidden = decode(ownerTx(ROUTER, "go", [], [entry]), simulation());
    expect(hidden.outflows).toEqual([flow(XLM_SAC, "10", BOB, "auth_tree", true)]);
    expect(hidden.fullyDecoded).toBe(false);
    expect(hidden.notes).toContain(`the owner authorizes moving 10 of ${XLM_SAC} to ${BOB}, which the simulation's events do not show`);

    const approve = byAddress(OWNER, 9, call(USDC.sac, "approve", [addr(OWNER), addr(ROUTER), i128(4), u32(70)]));
    const approveShown = decode(ownerTx(ROUTER, "go", [], [approve]), simulation({ events: [event(USDC.sac, [sym("approve"), addr(OWNER), addr(ROUTER), str(USDC_ASSET)], xdr.ScVal.scvVec([i128(4), u32(70)]))] }));
    expect(approveShown.allowances).toHaveLength(1);
    expect(approveShown.fullyDecoded).toBe(true);
    const approveHidden = decode(ownerTx(ROUTER, "go", [], [approve]), simulation({ events: [event(USDC.sac, [sym("approve"), addr(OWNER), addr(ROUTER), str(USDC_ASSET)], xdr.ScVal.scvVec([i128(4), u32(71)]))] }));
    expect(approveHidden.allowances.map((a) => [a.expirationLedger, a.source])).toEqual([
      [71, "sac_event"],
      [70, "auth_tree"],
    ]);
    expect(approveHidden.fullyDecoded).toBe(false);
  });

  it("collects contracts from calls, events and the footprint", () => {
    const e = decode(ownerTx(), simulation({ readOnly: [instanceKey(contract(40))], readWrite: [instanceKey(contract(41))] }));
    expect(e.contracts).toEqual([XLM_SAC, contract(40), contract(41)].sort());
  });

  it("notes a simulation that needs a restore first", () => {
    const e = decode(ownerTx(), simulation({ restore: true, events: [sacTransfer(XLM_SAC, "native", OWNER, ALICE, 5)] }));
    expect(e.simulated).toBe(true);
    expect(e.notes).toEqual(["the simulation needs archived ledger entries restored first"]);
  });

  it("matches a muxed recipient in an owner auth tree to the SAC event's base address", () => {
    const entry = byAddress(OWNER, 9, call(XLM_SAC, "transfer", [addr(OWNER), addr(muxed(ALICE, "77")), i128(10)]));
    const data = xdr.ScVal.scvMap([
      new xdr.ScMapEntry({ key: sym("amount"), val: i128(10) }),
      new xdr.ScMapEntry({ key: sym("to_muxed_id"), val: nativeToScVal(77n, { type: "u64" }) }),
    ]);
    const e = decode(ownerTx(ROUTER, "go", [], [entry]), simulation({ events: [event(XLM_SAC, [sym("transfer"), addr(OWNER), addr(ALICE), str("native")], data)] }));
    expect(e.calls[1]?.args).toEqual([OWNER, ALICE, "10"]);
    expect(e.outflows).toEqual([flow(XLM_SAC, "10", ALICE, "sac_event", true)]);
    expect(e.fullyDecoded).toBe(true);
    expect(e.notes).toEqual([]);
  });

  it("unwraps a fee-bumped Soroban transaction", () => {
    const inner = buildTx(OWNER, [invoke(XLM_SAC, "transfer", [addr(OWNER), addr(ALICE), i128(5)])], { fee: "1000" });
    const bump = TransactionBuilder.buildFeeBumpTransaction(BOB, "2000", inner, NETWORK_PASSPHRASE);
    const e = decode(bump.toXdr(), simulation({ events: [sacTransfer(XLM_SAC, "native", OWNER, ALICE, 5)], minResourceFee: "900" }));
    expect(e).toMatchObject({ source: OWNER, feeSource: BOB, declaredFee: bump.fee, soroban: true, simulated: true, simulatedFee: "1000", fullyDecoded: true });
    expect(e.declaredFee).not.toBe(inner.fee);
    expect(e.outflows).toEqual([flow(XLM_SAC, "5", ALICE, "sac_event", true)]);
    expect(e.calls[0]).toMatchObject({ contract: XLM_SAC, fn: "transfer", root: true, authorizedByOwner: true });
    expect(e.innerFee).toBe(inner.fee);
  });

  it("gives a fee-bumped Soroban transaction's inner fee with its resource fee", () => {
    const inner = new TransactionBuilder(new Account(OWNER, "100"), { fee: "100", networkPassphrase: NETWORK_PASSPHRASE })
      .addOperation(invoke(XLM_SAC, "transfer", [addr(OWNER), addr(ALICE), i128(5)]))
      .setSorobanData(new SorobanDataBuilder().setResourceFee(500_000_000).build())
      .setTimebounds(0, 0)
      .build();
    const bump = TransactionBuilder.buildFeeBumpTransaction(BOB, "100", inner, NETWORK_PASSPHRASE);
    const e = decode(bump.toXdr(), simulation({ events: [sacTransfer(XLM_SAC, "native", OWNER, ALICE, 5)], minResourceFee: "900" }));
    expect(e).toMatchObject({ feeSource: BOB, declaredFee: bump.fee, innerFee: "500000100", simulatedFee: "1000" });
  });

  it("does not trust a simulation fee that is not an amount", () => {
    const sim = simulation({ events: [sacTransfer(XLM_SAC, "native", OWNER, ALICE, 5)] }) as rpc.Api.SimulateTransactionSuccessResponse;
    const e = decode(ownerTx(), { ...sim, minResourceFee: "12e3" });
    expect(e).toMatchObject({ simulated: true, simulatedFee: null, fullyDecoded: false });
    expect(e.notes).toEqual(['the simulation\'s minResourceFee is not an amount: "12e3"']);
  });

  it("treats a failed simulation as not simulated", () => {
    const e = decode(ownerTx(), failedSimulation("HostError: Error(Contract, #10)\n\nEvent log (newest first):\n   0: [Diagnostic Event] ..."));
    expect(e).toMatchObject({ simulated: false, simulatedFee: null, fullyDecoded: false });
    expect(e.notes).toEqual(["the simulation failed: HostError: Error(Contract, #10)"]);
    // The root call still shows what would move.
    expect(e.outflows).toEqual([flow(XLM_SAC, "5", ALICE, "auth_tree", true)]);
  });
});
