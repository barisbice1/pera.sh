// Builders for the effects decoder tests. Synthetic data only: addresses come from fixed bytes,
// there are no key pairs and nothing here can sign. Not exported from the package.
import { Account, Address, MuxedAccount, nativeToScVal, Operation, rpc, SorobanDataBuilder, StrKey, TransactionBuilder, xdr } from "@stellar/stellar-sdk";
import type { Transaction } from "@stellar/stellar-sdk";
import { NETWORK_PASSPHRASE } from "@pera/core/constants";
import { defaultRegistry, type DecodedEffects } from "@pera/policy";
import { decodeTransaction } from "./transaction";

export const account = (n: number): string => StrKey.encodeEd25519PublicKey(new Uint8Array(32).fill(n));
export const contract = (n: number): string => StrKey.encodeContract(new Uint8Array(32).fill(n));
export const muxed = (g: string, id: string): string => new MuxedAccount(new Account(g, "0"), id).accountId();

export const OWNER = account(1);
export const ALICE = account(2);
export const BOB = account(3);
/** A token contract that is not a Stellar Asset Contract. */
export const TOKEN = contract(9);
export const ROUTER = contract(10);
export const registry = defaultRegistry();

export const addr = (a: string): xdr.ScVal => new Address(a).toScVal();
export const i128 = (n: bigint | number): xdr.ScVal => nativeToScVal(BigInt(n), { type: "i128" });
export const u32 = (n: number): xdr.ScVal => xdr.ScVal.scvU32(n);
export const sym = (s: string): xdr.ScVal => xdr.ScVal.scvSymbol(s);
export const str = (s: string): xdr.ScVal => xdr.ScVal.scvString(s);

/** A transaction from `source` (G… or a MuxedAccount), fee 100 per op, time bounds [0, 0] unless given. */
export function buildTx(source: string | MuxedAccount, ops: xdr.Operation[], opts: { fee?: string; timeBounds?: [number, number] } = {}): Transaction {
  const builder = new TransactionBuilder(typeof source === "string" ? new Account(source, "100") : source, {
    fee: opts.fee ?? "100",
    networkPassphrase: NETWORK_PASSPHRASE,
  });
  for (const op of ops) builder.addOperation(op);
  const [min, max] = opts.timeBounds ?? [0, 0];
  return builder.setTimebounds(min, max).build();
}

export function invoke(contractId: string, fn: string, args: xdr.ScVal[], auth: xdr.SorobanAuthorizationEntry[] = [], source?: string): xdr.Operation {
  return Operation.invokeContractFunction({ contract: contractId, function: fn, args, auth, ...(source === undefined ? {} : { source }) });
}

/** One node of an authorization tree. */
export function call(contractId: string, fn: string, args: xdr.ScVal[], subs: xdr.SorobanAuthorizedInvocation[] = []): xdr.SorobanAuthorizedInvocation {
  return new xdr.SorobanAuthorizedInvocation({
    function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
      new xdr.InvokeContractArgs({ contractAddress: new Address(contractId).toScAddress(), functionName: fn, args }),
    ),
    subInvocations: subs,
  });
}

export const addressCredentials = (address: string, expiration: number): xdr.SorobanAddressCredentials =>
  new xdr.SorobanAddressCredentials({ address: new Address(address).toScAddress(), nonce: 7n, signatureExpirationLedger: expiration, signature: xdr.ScVal.scvVoid() });

export const byAddress = (address: string, expiration: number, root: xdr.SorobanAuthorizedInvocation): xdr.SorobanAuthorizationEntry =>
  new xdr.SorobanAuthorizationEntry({ credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(addressCredentials(address, expiration)), rootInvocation: root });

export const byAddressV2 = (address: string, expiration: number, root: xdr.SorobanAuthorizedInvocation): xdr.SorobanAuthorizationEntry =>
  new xdr.SorobanAuthorizationEntry({ credentials: xdr.SorobanCredentials.sorobanCredentialsAddressV2(addressCredentials(address, expiration)), rootInvocation: root });

export const bySourceAccount = (root: xdr.SorobanAuthorizedInvocation): xdr.SorobanAuthorizationEntry =>
  new xdr.SorobanAuthorizationEntry({ credentials: xdr.SorobanCredentials.sorobanCredentialsSourceAccount(), rootInvocation: root });

/** CAP-71 entry for `address`, signed by `delegate`, which in turn names `nested` as its own delegate. */
export function byDelegates(address: string, expiration: number, delegate: string, nested: string | null, root: xdr.SorobanAuthorizedInvocation): xdr.SorobanAuthorizationEntry {
  const signature = (a: string, inner: xdr.SorobanDelegateSignature[]) =>
    new xdr.SorobanDelegateSignature({ address: new Address(a).toScAddress(), signature: xdr.ScVal.scvVoid(), nestedDelegates: inner });
  const delegates = [signature(delegate, nested === null ? [] : [signature(nested, [])])];
  return new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsAddressWithDelegates(
      new xdr.SorobanAddressCredentialsWithDelegates({ addressCredentials: addressCredentials(address, expiration), delegates }),
    ),
    rootInvocation: root,
  });
}

/** A base64 DiagnosticEvent emitted by `contractId`. */
export function event(contractId: string, topics: xdr.ScVal[], data: xdr.ScVal, opts: { success?: boolean; type?: "contract" | "diagnostic" | "system" } = {}): string {
  return new xdr.DiagnosticEvent({
    inSuccessfulContractCall: opts.success ?? true,
    event: new xdr.ContractEvent({
      ext: xdr.ExtensionPoint.v0(),
      contractId: new xdr.ContractId(StrKey.decodeContract(contractId)),
      type: xdr.ContractEventType.fromName(opts.type ?? "contract"),
      body: xdr.ContractEventBody.v0(new xdr.ContractEventV0({ topics, data })),
    }),
  }).toXdr("base64");
}

export const instanceKey = (contractId: string): xdr.LedgerKey =>
  xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({ contract: new Address(contractId).toScAddress(), key: xdr.ScVal.scvLedgerKeyContractInstance(), durability: xdr.ContractDataDurability.persistent }),
  );

export interface SimulationOpts {
  events?: string[];
  auth?: xdr.SorobanAuthorizationEntry[];
  minResourceFee?: string;
  readOnly?: xdr.LedgerKey[];
  readWrite?: xdr.LedgerKey[];
  restore?: boolean;
}

/** A successful simulation, parsed from raw RPC JSON as the API would get it. */
export function simulation(opts: SimulationOpts = {}): rpc.Api.SimulateTransactionResponse {
  const transactionData = new SorobanDataBuilder().setFootprint(opts.readOnly ?? [], opts.readWrite ?? []).build().toXdr("base64");
  return rpc.parseRawSimulation({
    id: "1",
    latestLedger: 1000,
    minResourceFee: opts.minResourceFee ?? "5000",
    transactionData,
    events: opts.events ?? [],
    results: [{ auth: (opts.auth ?? []).map((e) => e.toXdr("base64")), xdr: xdr.ScVal.scvVoid().toXdr("base64") }],
    ...(opts.restore ? { restorePreamble: { minResourceFee: "300", transactionData } } : {}),
  });
}

export const failedSimulation = (error: string, events: string[] = []): rpc.Api.SimulateTransactionResponse =>
  rpc.parseRawSimulation({ id: "1", latestLedger: 1000, error, events });

export function decode(tx: Transaction | string, simulationResponse?: rpc.Api.SimulateTransactionResponse | null, owner: string = OWNER): DecodedEffects {
  return assertJsonSafe(decodeTransaction(typeof tx === "string" ? tx : tx.toXdr(), { owner, registry, simulation: simulationResponse ?? null }));
}

/**
 * Effects are stored as jsonb and shown on cards: everything must be plain JSON (no bigint,
 * undefined, class instances or byte arrays). Returns the value so decoders can be wrapped.
 */
export function assertJsonSafe<T>(value: T): T {
  const check = (v: unknown, path: string): void => {
    if (v === null || typeof v === "boolean" || typeof v === "string") return;
    if (typeof v === "number") {
      if (!Number.isFinite(v)) throw new Error(`${path}: non-finite number`);
      return;
    }
    if (Array.isArray(v)) {
      v.forEach((item, i) => check(item, `${path}[${i}]`));
      return;
    }
    if (typeof v === "object" && Object.getPrototypeOf(v) === Object.prototype) {
      for (const [k, item] of Object.entries(v)) check(item, `${path}.${k}`);
      return;
    }
    throw new Error(`${path}: not JSON-safe (${typeof v})`);
  };
  check(value, "$");
  return value;
}
