import { PeraError, isContractId, isGAddress } from "@pera/core";
import type { xdr } from "@stellar/stellar-sdk";
import { type SoroswapContractKind, type SwapEntrypoint, findSwapEntrypoint } from "./soroswap-abi";
import { type SigningFacts, type ValidationProblem, addressOf, decodeTransaction, scvAddress, scvAddressVec, scvI128, signingFacts } from "./validation";

export type SoroswapXdrProblemCode =
  | "invalid_xdr"
  | "fee_bump"
  | "source_not_owner"
  | "op_count"
  | "op_type"
  | "op_source_not_owner"
  | "host_function"
  | "contract_not_allowed"
  | "function_not_allowed"
  | "bad_args"
  | "recipient_not_owner"
  | "auth_credentials"
  | "auth_root_mismatch"
  | "auth_sub_invocation"
  | "auth_amount"
  | "quote_mismatch";

export interface SoroswapXdrOptions {
  owner: string;
  /** SOROSWAP_ROUTER_ID / SOROSWAP_AGGREGATOR_ID from env: loaded at deploy time, never hard-coded. */
  routerId: string;
  aggregatorId: string;
  /** When given, the call must also match the quote the owner sees (assets, exact input, at least the minimum output). */
  quote?: { assetIn: string; assetOut: string; amountIn: string; minOut: string };
}

export type SoroswapXdrResult =
  | ({ ok: true; kind: SoroswapContractKind; contract: string; fn: string } & SigningFacts)
  | { ok: false; problems: ValidationProblem<SoroswapXdrProblemCode>[] };

interface SwapArgs {
  recipient: string;
  tokenIn: string;
  tokenOut: string;
  amountIn: bigint;
  amountOut: bigint;
}

type Problems = ValidationProblem<SoroswapXdrProblemCode>[];

const INT = /^(0|[1-9][0-9]{0,38})$/;

/**
 * Checks an XDR from POST /quote/build (plan 5.4, A path), after capInclusionFee at most lowered its
 * inclusion bid. Any problem means deny. The XDR is never re-prepared, so what is checked here is what gets signed:
 * - the source is the owner and the only operation is one invokeHostFunction with no foreign source;
 * - it calls a swap entrypoint of the env router or aggregator;
 * - the recipient argument (`to` / `user`) is the owner;
 * - every auth entry uses source-account credentials and authorizes exactly this call, with only
 *   the owner's token_in transfer below it, for no more than the call's input (none at all is
 *   tolerated: such a transaction can only fail).
 */
export function validateSoroswapXdr(txXdr: string, opts: SoroswapXdrOptions): SoroswapXdrResult {
  if (!isGAddress(opts.owner) || !isContractId(opts.routerId) || !isContractId(opts.aggregatorId)) {
    throw new PeraError("swap_invalid_input", "owner must be a G… account and routerId/aggregatorId C… contracts");
  }
  // One id for both would make the argument layout ambiguous.
  if (opts.routerId === opts.aggregatorId) throw new PeraError("swap_invalid_input", "routerId and aggregatorId must differ");
  if (opts.quote && !(INT.test(opts.quote.amountIn) && INT.test(opts.quote.minOut))) {
    throw new PeraError("swap_invalid_input", "quote.amountIn and quote.minOut must be integer amounts in stroops");
  }
  const problems: Problems = [];
  const fail = (): SoroswapXdrResult => ({ ok: false, problems });
  const decoded = decodeTransaction(txXdr);
  if ("problem" in decoded) {
    problems.push(decoded.problem);
    return fail();
  }
  const { tx } = decoded;
  if (tx.source !== opts.owner) problems.push({ code: "source_not_owner", message: `transaction source ${tx.source} is not the owner` });
  if (tx.operations.length !== 1) {
    problems.push({ code: "op_count", message: `expected exactly one operation, got ${tx.operations.length}` });
  }
  const op = tx.operations[0];
  if (!op) return fail();
  if (op.type !== "invokeHostFunction") {
    problems.push({ code: "op_type", message: `operation is ${op.type}, not invokeHostFunction` });
    return fail();
  }
  if (op.source !== undefined && op.source !== opts.owner) {
    problems.push({ code: "op_source_not_owner", message: `operation source ${op.source} is not the owner` });
  }
  const func = op.func;
  if (func.type !== "hostFunctionTypeInvokeContract") {
    problems.push({ code: "host_function", message: `host function is ${func.type}, not a contract call` });
    return fail();
  }
  const call = func.invokeContract;
  const contract = addressOf(call.contractAddress) ?? "(unreadable address)";
  const kind: SoroswapContractKind | null = contract === opts.routerId ? "router" : contract === opts.aggregatorId ? "aggregator" : null;
  if (kind === null) {
    problems.push({ code: "contract_not_allowed", message: `calls ${contract}, which is neither the Soroswap router nor the aggregator` });
    return fail();
  }
  const fn = call.functionName.toString();
  const entry = findSwapEntrypoint(kind, fn);
  if (!entry) {
    problems.push({ code: "function_not_allowed", message: `${fn} is not a swap entrypoint of the Soroswap ${kind}` });
    return fail();
  }
  const args = readSwapArgs(entry, call.args, problems);
  if (!args) return fail();
  if (args.recipient !== opts.owner) {
    problems.push({ code: "recipient_not_owner", message: `${entry.recipient.name} is ${args.recipient}, not the owner` });
  }
  checkAuth(op.auth ?? [], { call, contract, entry, args, owner: opts.owner }, problems);
  if (opts.quote) checkQuote(entry, args, opts.quote, problems);
  return problems.length > 0 ? fail() : { ok: true, kind, contract, fn, ...signingFacts(tx) };
}

function readSwapArgs(entry: SwapEntrypoint, args: xdr.ScVal[], problems: Problems): SwapArgs | null {
  const bad = (message: string): null => {
    problems.push({ code: "bad_args", message: `${entry.fn}: ${message}` });
    return null;
  };
  if (args.length !== entry.argCount) return bad(`expected ${entry.argCount} arguments, got ${args.length}`);
  const recipient = scvAddress(args[entry.recipient.index]);
  if (recipient === null) return bad(`${entry.recipient.name} is not an address`);
  const amountIn = scvI128(args[entry.amountIn.index]);
  const amountOut = scvI128(args[entry.amountOut.index]);
  if (amountIn === null || amountOut === null) return bad(`${entry.amountIn.name}/${entry.amountOut.name} are not i128`);
  let tokenIn: string | null;
  let tokenOut: string | null;
  if (entry.tokens.from === "path") {
    const path = scvAddressVec(args[entry.tokens.index]);
    if (path === null || path.length < 2) return bad("path is not a list of at least two token addresses");
    tokenIn = path[0] ?? null;
    tokenOut = path[path.length - 1] ?? null;
  } else {
    tokenIn = scvAddress(args[entry.tokens.tokenIn]);
    tokenOut = scvAddress(args[entry.tokens.tokenOut]);
  }
  if (tokenIn === null || tokenOut === null) return bad("token_in/token_out are not addresses");
  return { recipient, tokenIn, tokenOut, amountIn, amountOut };
}

function checkAuth(
  auth: xdr.SorobanAuthorizationEntry[],
  ctx: { call: xdr.InvokeContractArgs; contract: string; entry: SwapEntrypoint; args: SwapArgs; owner: string },
  problems: Problems,
): void {
  auth.forEach((entry, i) => {
    const cred = entry.credentials;
    if (cred.type !== "sorobanCredentialsSourceAccount") {
      const who = credentialAddress(cred);
      const whom = who === null ? "" : who === ctx.owner ? " for the owner" : ` for ${who}`;
      problems.push({
        code: "auth_credentials",
        message: `auth entry ${i} uses ${cred.type}${whom}; only source-account credentials (the owner's envelope signature) are accepted`,
      });
      return;
    }
    const root = entry.rootInvocation;
    if (root.function.type !== "sorobanAuthorizedFunctionTypeContractFn" || !root.function.contractFn.equals(ctx.call)) {
      problems.push({ code: "auth_root_mismatch", message: `auth entry ${i} authorizes something other than the swap call` });
      return;
    }
    let pulled = 0n;
    root.subInvocations.forEach((sub, j) => {
      const amount = ownerTransferAmount(sub, ctx);
      if (amount === null) {
        problems.push({
          code: "auth_sub_invocation",
          message: `auth entry ${i}, sub-invocation ${j}: only ${ctx.args.tokenIn}.transfer(owner, ${ctx.entry.pullsTo === "self" ? "aggregator" : "pair"}, amount) is accepted`,
        });
        return;
      }
      pulled += amount;
    });
    if (pulled > ctx.args.amountIn) {
      problems.push({ code: "auth_amount", message: `auth entry ${i} authorizes ${pulled} of token_in, more than the call's ${ctx.args.amountIn}` });
    }
  });
}

/** Amount of an authorized `token_in.transfer(owner, pair | aggregator, amount)` with nothing below it; null otherwise. */
function ownerTransferAmount(
  sub: xdr.SorobanAuthorizedInvocation,
  ctx: { contract: string; entry: SwapEntrypoint; args: SwapArgs; owner: string },
): bigint | null {
  if (sub.function.type !== "sorobanAuthorizedFunctionTypeContractFn" || sub.subInvocations.length > 0) return null;
  const c = sub.function.contractFn;
  if (addressOf(c.contractAddress) !== ctx.args.tokenIn || c.functionName.toString() !== "transfer" || c.args.length !== 3) return null;
  if (scvAddress(c.args[0]) !== ctx.owner) return null;
  const to = scvAddress(c.args[1]);
  if (to === null || (ctx.entry.pullsTo === "self" ? to !== ctx.contract : !to.startsWith("C"))) return null;
  const amount = scvI128(c.args[2]);
  return amount !== null && amount >= 0n ? amount : null;
}

function credentialAddress(cred: xdr.SorobanCredentials): string | null {
  switch (cred.type) {
    case "sorobanCredentialsAddress":
      return addressOf(cred.address.address);
    case "sorobanCredentialsAddressV2":
      return addressOf(cred.addressV2.address);
    case "sorobanCredentialsAddressWithDelegates":
      return addressOf(cred.addressWithDelegates.addressCredentials.address);
    default:
      return null;
  }
}

function checkQuote(entry: SwapEntrypoint, args: SwapArgs, quote: NonNullable<SoroswapXdrOptions["quote"]>, problems: Problems): void {
  const mismatch = (message: string) => problems.push({ code: "quote_mismatch", message });
  if (entry.tradeType !== "EXACT_IN") mismatch(`${entry.fn} is not an exact-input swap`);
  if (args.tokenIn !== quote.assetIn) mismatch(`token_in is ${args.tokenIn}, the quote sells ${quote.assetIn}`);
  if (args.tokenOut !== quote.assetOut) mismatch(`token_out is ${args.tokenOut}, the quote buys ${quote.assetOut}`);
  if (args.amountIn.toString() !== quote.amountIn) mismatch(`${entry.amountIn.name} is ${args.amountIn}, the quote is for ${quote.amountIn}`);
  if (args.amountOut < BigInt(quote.minOut)) mismatch(`${entry.amountOut.name} is ${args.amountOut}, below the quoted minimum ${quote.minOut}`);
}
