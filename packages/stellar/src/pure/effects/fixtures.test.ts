import { readdirSync, readFileSync } from "node:fs";
import { rpc, StrKey, TransactionBuilder } from "@stellar/stellar-sdk";
import type { Transaction } from "@stellar/stellar-sdk";
import { NETWORK_PASSPHRASE, USDC, XLM_SAC } from "@pera/core/constants";
import type { DecodedEffects } from "@pera/policy";
import { describe, expect, it } from "vitest";
import { decodeAuthEntry, decodeTransaction } from "./index";
import { assertJsonSafe, registry } from "./test-helpers";

/** A testnet simulation recorded by scripts/spike-record-effects-fixtures.ts. */
interface Fixture {
  description: string;
  owner: string;
  context: Record<string, string | number>;
  envelopeXdr: string;
  rawSimulation: Omit<rpc.Api.RawSimulateTransactionResponse, "id">;
}

function load(name: string) {
  const fx = JSON.parse(readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url), "utf8")) as Fixture;
  // Recorded responses carry no JSON-RPC id.
  const simulation = rpc.parseRawSimulation({ id: name, ...fx.rawSimulation });
  const decode = (envelopeXdr = fx.envelopeXdr) => assertJsonSafe(decodeTransaction(envelopeXdr, { owner: fx.owner, registry, simulation }));
  return { ...fx, simulation, decode };
}

const feeOf = (fx: Fixture) => (BigInt(fx.rawSimulation.minResourceFee ?? "0") + 100n).toString();
const effectsOnly = (e: DecodedEffects) => ({ outflows: e.outflows, inflows: e.inflows, allowances: e.allowances, calls: e.calls, contracts: e.contracts, fullyDecoded: e.fullyDecoded, simulatedFee: e.simulatedFee });
/** Every recording, including any a later re-recording adds (e.g. usdc-approve-no-trustline). */
const ALL = readdirSync(new URL("./fixtures/", import.meta.url))
  .filter((f) => f.endsWith(".json"))
  .map((f) => f.slice(0, -".json".length));

describe("decodeTransaction: recorded testnet simulations", () => {
  it.each(ALL)("%s decodes as a testnet Soroban transaction", (name) => {
    const fx = load(name);
    const e = fx.decode();
    const ok = rpc.Api.isSimulationSuccess(fx.simulation);
    expect(e).toMatchObject({ kind: "transaction", network: "stellar:testnet", soroban: true, hostFunction: "invokeContract", simulated: ok, fullyDecoded: ok });
    expect(e.simulatedFee).toBe(ok ? feeOf(fx) : null);
    expect(e.calls[0]?.root).toBe(true);
  });

  it("XLM SAC transfer from the owner", () => {
    const fx = load("xlm-sac-transfer");
    const e = fx.decode();
    const args = [fx.owner, fx.context["recipient"], fx.context["amount"]];
    expect(e).toMatchObject({ source: fx.owner, feeSource: fx.owner, simulated: true, simulatedFee: feeOf(fx), fullyDecoded: true, inflows: [], allowances: [], authExpirations: [], contracts: [XLM_SAC], notes: [] });
    expect(e.outflows).toEqual([{ asset: XLM_SAC, amount: fx.context["amount"], counterparty: fx.context["recipient"], source: "sac_event", verifiedSac: true }]);
    expect(e.calls).toEqual([
      { contract: XLM_SAC, fn: "transfer", args, root: true, authorizedByOwner: true, depth: 0 },
      { contract: XLM_SAC, fn: "transfer", args, root: false, authorizedByOwner: true, depth: 0 },
    ]);
  });

  it("XLM SAC transfer the owner authorizes with an address-credential entry", () => {
    const fx = load("xlm-sac-transfer-owner-auth-entry");
    const e = fx.decode();
    expect(e.source).toBe(fx.context["txSource"]);
    expect(e.outflows).toEqual([{ asset: XLM_SAC, amount: fx.context["amount"], counterparty: fx.context["recipient"], source: "sac_event", verifiedSac: true }]);
    expect(e.calls.map((c) => [c.root, c.authorizedByOwner])).toEqual([
      [true, false],
      [false, true],
    ]);
    // Simulation leaves the expiration to the signer.
    expect(e.authExpirations).toEqual([0]);
    expect(e.fullyDecoded).toBe(true);

    if (!rpc.Api.isSimulationSuccess(fx.simulation)) throw new Error("expected a successful simulation");
    const authEntry = fx.simulation.result?.auth[0];
    expect(authEntry?.credentials.type).toBe("sorobanCredentialsAddressV2");
    const a = assertJsonSafe(decodeAuthEntry(authEntry!.toXdr("base64"), { owner: fx.owner, registry }));
    expect(a).toMatchObject({ kind: "auth_entry", source: fx.owner, authExpirations: [0], fullyDecoded: true, contracts: [XLM_SAC], ops: [] });
    expect(a.outflows).toEqual([{ asset: XLM_SAC, amount: fx.context["amount"], counterparty: fx.context["recipient"], source: "auth_tree", verifiedSac: true }]);
  });

  it("Soroswap XLM → test USDC swap: SAC outflow to the pair, SEP-41 inflow from it", () => {
    const fx = load("soroswap-swap-xlm-usdc");
    const e = fx.decode();
    const pair = e.outflows[0]?.counterparty ?? "";
    expect(StrKey.isValidContract(pair)).toBe(true);
    expect(e.outflows).toEqual([{ asset: XLM_SAC, amount: fx.context["amountIn"], counterparty: pair, source: "sac_event", verifiedSac: true }]);
    expect(e.inflows).toHaveLength(1);
    expect(e.inflows[0]).toMatchObject({ asset: fx.context["tokenOut"], counterparty: pair, source: "sep41_event", verifiedSac: false });
    expect(BigInt(e.inflows[0]?.amount ?? "0")).toBeGreaterThan(0n);
    // An inbound SEP-41 transfer keeps the swap fully decoded.
    expect(e.fullyDecoded).toBe(true);
    expect(e.simulatedFee).toBe(feeOf(fx));
    expect(e.calls[0]).toEqual({
      contract: fx.context["router"],
      fn: "swap_exact_tokens_for_tokens",
      args: [fx.context["amountIn"], "0", [XLM_SAC, fx.context["tokenOut"]], fx.owner, fx.context["deadline"]],
      root: true,
      authorizedByOwner: true,
      depth: 0,
    });
    expect(e.calls.slice(1).map((c) => [c.contract, c.fn, c.depth, c.authorizedByOwner])).toEqual([
      [fx.context["router"], "swap_exact_tokens_for_tokens", 0, true],
      [XLM_SAC, "transfer", 1, true],
    ]);
    expect(e.contracts).toEqual([fx.context["router"], fx.context["tokenOut"], XLM_SAC, pair].sort());
  });

  it("USDC SAC approve to the TokenMessengerMinter", () => {
    const fx = load("usdc-approve");
    const e = fx.decode();
    expect(e.allowances).toEqual([
      { asset: USDC.sac, spender: fx.context["spender"], amount: fx.context["amount"], expirationLedger: fx.context["liveUntilLedger"], source: "sac_event", verifiedSac: true },
    ]);
    expect(e).toMatchObject({ outflows: [], inflows: [], fullyDecoded: true, simulatedFee: feeOf(fx), contracts: [USDC.sac], notes: [] });
  });

  it("a failing simulation: not simulated, not fully decoded, root call still shown", () => {
    const fx = load("xlm-sac-transfer-insufficient-balance");
    const e = fx.decode();
    expect(e).toMatchObject({ simulated: false, simulatedFee: null, fullyDecoded: false, notes: ["the simulation failed: HostError: Error(Contract, #10)"] });
    expect(e.outflows).toEqual([{ asset: XLM_SAC, amount: fx.context["amount"], counterparty: fx.context["recipient"], source: "auth_tree", verifiedSac: true }]);
  });

  it.each(["xlm-sac-transfer", "xlm-sac-transfer-owner-auth-entry", "soroswap-swap-xlm-usdc", "usdc-approve"])("%s decodes the same after assembly", (name) => {
    const fx = load(name);
    const raw = TransactionBuilder.fromXdr(fx.envelopeXdr, NETWORK_PASSPHRASE) as Transaction;
    const assembled = rpc.assembleTransaction(raw, fx.simulation).build();
    const before = fx.decode();
    const after = fx.decode(assembled.toXdr());
    expect(effectsOnly(after)).toEqual(effectsOnly(before));
    expect(after.authExpirations).toEqual(before.authExpirations);
    // assembleTransaction declares the inclusion fee plus the resource fee: exactly the simulated fee.
    expect(after.declaredFee).toBe(feeOf(fx));
    expect(after.ops[0]?.details["auth"]).not.toEqual([]);
  });
});
