/**
 * The testnet contracts the mock world's FakeChain plays: pera's demo contract (write) and Circle's
 * USDC SAC approve plus the CCTP TokenMessengerMinter burn (bridge). Same behaviour as the API's own
 * bridge and write tests: approve records an allowance, deposit_for_burn needs a live one and moves the
 * owner's USDC. Nothing here holds a key.
 */
import { CCTP, USDC } from "@pera/core";
import { contractSpecOf, sacApproveEvent, sacTransferEvent, type FakeChain } from "@pera/api/testing";
import { addr, bySourceAccount, call } from "@pera/stellar/testing";
import { scValToNative, StrKey, type xdr } from "@stellar/stellar-sdk";

/** pera's demo contract: ping(note) moves no funds, tip(from, amount) sends the owner's USDC to the contract. */
export const DEMO_CONTRACT_SPEC = contractSpecOf([
  { name: "ping", inputs: [{ name: "note", type: "string" }], output: "string" },
  { name: "tip", inputs: [{ name: "from", type: "address" }, { name: "amount", type: "i128" }] },
]);

/** A contract no policy lists: write to it is denied (write_allowlist). Fixed bytes, so it is the same every run. */
export const STRANGER_CONTRACT_ID = StrKey.encodeContract(Buffer.alloc(32, 0x42));

const native = (v: xdr.ScVal | undefined): unknown => (v === undefined ? undefined : scValToNative(v));
const bigOf = (v: xdr.ScVal | undefined): bigint => BigInt(native(v) as bigint);

/** Registers the demo contract's interface and its tip transfer on the chain. */
export function installDemoContract(chain: FakeChain, demoContractId: string): void {
  chain.registerContractSpec(demoContractId, DEMO_CONTRACT_SPEC);
  chain.simulateCall(demoContractId, "tip", (args) => {
    const from = native(args[0]) as string;
    const amount = bigOf(args[1]);
    const transfer = call(USDC.sac, "transfer", [addr(from), addr(demoContractId), args[1]!]);
    return {
      events: [sacTransferEvent("USDC", from, demoContractId, amount)],
      auth: [bySourceAccount(call(demoContractId, "tip", args, [transfer]))],
    };
  });
  chain.onInvoke(demoContractId, "tip", (args) => ({ transfers: [{ token: USDC.sac, from: native(args[0]) as string, to: demoContractId, amount: bigOf(args[1]) }] }));
  chain.onInvoke(demoContractId, "ping", (args) => ({ returnValue: args[0] }));
}

/**
 * Circle's USDC SAC approve and the TokenMessengerMinter's deposit_for_burn, as the bridge test plays
 * them: approve emits its CAP-67 event and records the allowance; deposit_for_burn needs a live
 * allowance, burns the owner's USDC and is authorized by the owner as transaction source.
 */
export function installCctp(chain: FakeChain): void {
  const tmm = CCTP.tokenMessengerMinter;
  const allowances = new Map<string, { amount: bigint; liveUntil: number }>();
  const live = (from: string, amount: bigint): boolean => {
    const a = allowances.get(from);
    return a !== undefined && a.amount >= amount && a.liveUntil >= chain.currentLedger().sequence;
  };
  chain.simulateCall(USDC.sac, "approve", (args) => ({
    events: [sacApproveEvent("USDC", native(args[0]) as string, native(args[1]) as string, bigOf(args[2]), native(args[3]) as number)],
    auth: [bySourceAccount(call(USDC.sac, "approve", args))],
  }));
  chain.onInvoke(USDC.sac, "approve", (args) => {
    allowances.set(native(args[0]) as string, { amount: bigOf(args[2]), liveUntil: native(args[3]) as number });
  });
  chain.simulateCall(tmm, "deposit_for_burn", (args) => {
    const from = native(args[0]) as string;
    const amount = bigOf(args[1]);
    if (!live(from, amount)) return { error: "HostError: Error(Contract, #9)" };
    return { events: [sacTransferEvent("USDC", from, tmm, amount)], auth: [bySourceAccount(call(tmm, "deposit_for_burn", args))] };
  });
  chain.onInvoke(tmm, "deposit_for_burn", (args) => {
    const from = native(args[0]) as string;
    const amount = bigOf(args[1]);
    if (!live(from, amount)) return { fail: "invoke_host_function_trapped" };
    allowances.delete(from);
    return { transfers: [{ token: USDC.sac, from, amount }] };
  });
}
