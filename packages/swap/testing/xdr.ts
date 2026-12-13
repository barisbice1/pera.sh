// Test-only builders of Soroswap-shaped and classic transactions. Addresses are encoded from fixed
// bytes and nothing is signed: no keys involved.
import { NETWORK_PASSPHRASE } from "@pera/core";
import { Account, Address, FeeBumpTransaction, Operation, StrKey, TransactionBuilder, nativeToScVal, xdr } from "@stellar/stellar-sdk";
import type { SoroswapContractKind } from "../src/soroswap-abi";

export const gAddress = (n: number): string => StrKey.encodeEd25519PublicKey(new Uint8Array(32).fill(n));
export const contractId = (n: number): string => StrKey.encodeContract(new Uint8Array(32).fill(n));

export const OWNER = gAddress(1);
export const STRANGER = gAddress(2);
export const ROUTER = contractId(20);
export const AGGREGATOR = contractId(21);
export const PAIR = contractId(22);
export const TOKEN_IN = contractId(23);
export const TOKEN_OUT = contractId(24);
export const OTHER_CONTRACT = contractId(30);
/** Fixed far-future expiry so built transactions are deterministic. */
export const MAX_TIME = 1_900_000_000;

export const addressVal = (a: string): xdr.ScVal => new Address(a).toScVal();
export const i128Val = (n: bigint): xdr.ScVal => nativeToScVal(n, { type: "i128" });

export interface SwapTxSpec {
  kind: SoroswapContractKind;
  /** Transaction source (default OWNER). */
  source?: string;
  owner?: string;
  /** Default ROUTER or AGGREGATOR by kind. */
  contract?: string;
  /** Default the exact-input entrypoint of the kind. */
  fn?: string;
  /** `to` / `user` (default owner). */
  recipient?: string;
  tokenIn?: string;
  tokenOut?: string;
  amountIn?: bigint;
  minOut?: bigint;
  /** Replaces the computed argument list (the auth root follows it unless rootArgs is given). */
  args?: xdr.ScVal[];
  /** Arguments of the authorized root call when they should differ from the host function's. */
  rootArgs?: xdr.ScVal[];
  /** Credentials of the single auth entry, "none" for no entry, or explicit entries. */
  auth?: "source" | "none" | "address" | "addressV2" | "delegates" | xdr.SorobanAuthorizationEntry[];
  /** Address of address-type credentials (default owner). */
  authAddress?: string;
  /** The authorized token_in.transfer: from (default owner), to (default PAIR or the aggregator), amount (default amountIn). */
  pull?: { from?: string; to?: string; amount?: bigint; token?: string } | "none";
  extraSubInvocations?: xdr.SorobanAuthorizedInvocation[];
  /** Source of the invokeHostFunction operation. */
  opSource?: string;
  /** Appended after the swap operation. */
  extraOps?: xdr.Operation[];
  sequence?: string;
}

const DEFAULT_FN: Record<SoroswapContractKind, string> = { router: "swap_exact_tokens_for_tokens", aggregator: "swap_exact_in" };

/** Host-function arguments in the order of the testnet router / aggregator v3 specs. */
export function swapArgs(spec: SwapTxSpec): xdr.ScVal[] {
  const owner = spec.owner ?? OWNER;
  const recipient = spec.recipient ?? owner;
  const tokenIn = spec.tokenIn ?? TOKEN_IN;
  const tokenOut = spec.tokenOut ?? TOKEN_OUT;
  const amountIn = spec.amountIn ?? 10_000_000n;
  const minOut = spec.minOut ?? 1_220_231n;
  if (spec.kind === "router") {
    // (amount_in, amount_out_min, path, to, deadline)
    return [i128Val(amountIn), i128Val(minOut), xdr.ScVal.scvVec([addressVal(tokenIn), addressVal(tokenOut)]), addressVal(recipient), xdr.ScVal.scvU64(BigInt(MAX_TIME))];
  }
  // (user, token_in, amount_in, token_out, min_out, routes, partner)
  return [addressVal(recipient), addressVal(tokenIn), i128Val(amountIn), addressVal(tokenOut), i128Val(minOut), xdr.ScVal.scvVec([]), xdr.ScVal.scvVoid()];
}

export function contractCall(contract: string, fn: string, args: xdr.ScVal[]): xdr.InvokeContractArgs {
  return new xdr.InvokeContractArgs({ contractAddress: new Address(contract).toScAddress(), functionName: fn, args });
}

export function invocation(call: xdr.InvokeContractArgs, subInvocations: xdr.SorobanAuthorizedInvocation[] = []): xdr.SorobanAuthorizedInvocation {
  return new xdr.SorobanAuthorizedInvocation({ function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(call), subInvocations });
}

function credentials(kind: "source" | "address" | "addressV2" | "delegates", address: string): xdr.SorobanCredentials {
  if (kind === "source") return xdr.SorobanCredentials.sorobanCredentialsSourceAccount();
  const creds = new xdr.SorobanAddressCredentials({
    address: new Address(address).toScAddress(),
    nonce: 1n,
    signatureExpirationLedger: 100,
    signature: xdr.ScVal.scvVoid(),
  });
  if (kind === "address") return xdr.SorobanCredentials.sorobanCredentialsAddress(creds);
  if (kind === "addressV2") return xdr.SorobanCredentials.sorobanCredentialsAddressV2(creds);
  return xdr.SorobanCredentials.sorobanCredentialsAddressWithDelegates(new xdr.SorobanAddressCredentialsWithDelegates({ addressCredentials: creds, delegates: [] }));
}

/** An unsigned Soroswap-shaped swap transaction (base64), authentic by default and mutable piece by piece. */
export function swapTx(spec: SwapTxSpec): string {
  const owner = spec.owner ?? OWNER;
  const contract = spec.contract ?? (spec.kind === "router" ? ROUTER : AGGREGATOR);
  const fn = spec.fn ?? DEFAULT_FN[spec.kind];
  const args = spec.args ?? swapArgs(spec);
  const call = contractCall(contract, fn, args);
  let auth: xdr.SorobanAuthorizationEntry[];
  if (Array.isArray(spec.auth)) {
    auth = spec.auth;
  } else if (spec.auth === "none") {
    auth = [];
  } else {
    const pull = spec.pull === "none" ? null : (spec.pull ?? {});
    const subs: xdr.SorobanAuthorizedInvocation[] = [];
    if (pull) {
      const to = pull.to ?? (spec.kind === "router" ? PAIR : contract);
      const transfer = contractCall(pull.token ?? spec.tokenIn ?? TOKEN_IN, "transfer", [
        addressVal(pull.from ?? owner),
        addressVal(to),
        i128Val(pull.amount ?? spec.amountIn ?? 10_000_000n),
      ]);
      subs.push(invocation(transfer));
    }
    subs.push(...(spec.extraSubInvocations ?? []));
    const root = spec.rootArgs ? contractCall(contract, fn, spec.rootArgs) : call;
    auth = [new xdr.SorobanAuthorizationEntry({ credentials: credentials(spec.auth ?? "source", spec.authAddress ?? owner), rootInvocation: invocation(root, subs) })];
  }
  const op = Operation.invokeHostFunction({
    func: xdr.HostFunction.hostFunctionTypeInvokeContract(call),
    auth,
    ...(spec.opSource === undefined ? {} : { source: spec.opSource }),
  });
  return classicTx({ source: spec.source ?? owner, ops: [op, ...(spec.extraOps ?? [])], sequence: spec.sequence });
}

/** Any unsigned transaction from operations (base64). */
export function classicTx(p: { source?: string; ops: xdr.Operation[]; sequence?: string; maxTime?: number }): string {
  const builder = new TransactionBuilder(new Account(p.source ?? OWNER, p.sequence ?? "100"), { fee: "100", networkPassphrase: NETWORK_PASSPHRASE });
  for (const op of p.ops) builder.addOperation(op);
  return builder.setTimebounds(0, p.maxTime ?? MAX_TIME).build().toXdr();
}

/** The same transaction wrapped in a fee bump paid by `feeSource` (unsigned). */
export function feeBumpOf(innerXdr: string, feeSource: string = STRANGER): string {
  const inner = TransactionBuilder.fromXDR(innerXdr, NETWORK_PASSPHRASE);
  if (inner instanceof FeeBumpTransaction) throw new Error("already a fee bump");
  return TransactionBuilder.buildFeeBumpTransaction(feeSource, "1000", inner, NETWORK_PASSPHRASE).toXdr();
}
