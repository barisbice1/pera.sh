// Soroban contract calls before simulation (plan 5.4 write): typed arguments from the on-chain spec,
// then an unsigned single-operation transaction with a short validity window.
import { Account, Contract, TransactionBuilder, type Transaction, type contract, type xdr } from "@stellar/stellar-sdk";
import { BASE_FEE_STROOPS, NETWORK_PASSPHRASE } from "@pera/core/constants";
import { PeraError, errorMessage } from "@pera/core/errors";
import { fromBase64 } from "./encoding";
import { assertAccountId, assertContractId, parseSequence, resolveNow } from "./validate";

/** Longest validity window a contract call may ask for: policy rule 4 caps maxTime at now + 5 min. */
export const CONTRACT_CALL_MAX_TIMEOUT_SEC = 300;

export interface ContractCallTxParams {
  /** Transaction source (G…), usually the owner. */
  source: string;
  /** The source's current sequence number (base-10); the transaction uses sequence + 1. */
  sequence: string;
  contract: string;
  fn: string;
  args: xdr.ScVal[];
  /** Inclusion fee in stroops (base-10); simulation adds the resource fee on assembly. Default 100. */
  fee?: string;
  /** maxTime = now + timeoutSec, 1-300 (default 300). minTime is 0. */
  timeoutSec?: number;
  /** Unix time in seconds (default: this machine's clock). */
  nowSec?: number;
}

/** Unsigned, unsimulated contract call with timebounds set; simulate and assemble it before signing. */
export function buildContractCallTx(p: ContractCallTxParams): Transaction {
  assertAccountId(p.source, "source");
  parseSequence(p.sequence);
  assertContractId(p.contract, "contract");
  if (typeof p.fn !== "string" || !/^[A-Za-z0-9_]{1,32}$/.test(p.fn)) {
    throw new PeraError("invalid_function", "fn must be a Soroban symbol (1-32 of A-Z, a-z, 0-9, _)");
  }
  const timeoutSec = p.timeoutSec ?? CONTRACT_CALL_MAX_TIMEOUT_SEC;
  if (!Number.isInteger(timeoutSec) || timeoutSec < 1 || timeoutSec > CONTRACT_CALL_MAX_TIMEOUT_SEC) {
    throw new PeraError("invalid_timeout", `timeoutSec must be an integer from 1 to ${CONTRACT_CALL_MAX_TIMEOUT_SEC}`);
  }
  const fee = p.fee ?? String(BASE_FEE_STROOPS);
  if (!/^[1-9][0-9]{0,9}$/.test(fee) || BigInt(fee) > 0xffffffffn) {
    throw new PeraError("invalid_fee", "fee must be a positive uint32 number of stroops");
  }
  const now = resolveNow(p.nowSec);
  return new TransactionBuilder(new Account(p.source, p.sequence), {
    fee,
    networkPassphrase: NETWORK_PASSPHRASE,
    timebounds: { minTime: 0, maxTime: now + timeoutSec },
  })
    .addOperation(new Contract(p.contract).call(p.fn, ...p.args))
    .build();
}

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v) && (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null);

// JSON numbers above 2^53 have already lost digits by the time they get here.
function findUnsafeNumber(value: unknown, path: string): string | null {
  if (typeof value === "number") return Number.isSafeInteger(value) ? null : path;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      const hit = findUnsafeNumber(value[i], `${path}[${i}]`);
      if (hit) return hit;
    }
  } else if (isPlainObject(value)) {
    for (const [k, v] of Object.entries(value)) {
      const hit = findUnsafeNumber(v, `${path}.${k}`);
      if (hit) return hit;
    }
  }
  return null;
}

/**
 * Converts JSON arguments keyed by parameter name into ScVals with the contract spec
 * (spec.funcArgsToScVals). Integers beyond 2^53 must be base-10 strings; bytes are base64 strings.
 * Unknown function, missing, extra or ill-typed arguments throw a PeraError naming the argument.
 */
export function contractArgsFromJson(spec: contract.Spec, fn: string, namedArgs: unknown): xdr.ScVal[] {
  let func: xdr.ScSpecFunctionV0;
  try {
    func = spec.getFunc(fn);
  } catch (e) {
    throw new PeraError("contract_fn_unknown", `the contract has no function "${fn}"`, { cause: e, details: { fn } });
  }
  const args = namedArgs ?? {};
  if (!isPlainObject(args)) {
    throw new PeraError("contract_args_invalid", "arguments must be a JSON object keyed by parameter name", { details: { fn } });
  }
  const names = func.inputs.map((input) => input.name.toString());
  const missing = names.filter((n) => !Object.hasOwn(args, n));
  if (missing.length > 0) {
    throw new PeraError("contract_args_missing", `missing argument(s) for ${fn}: ${missing.join(", ")}`, {
      details: { fn, missing, expected: names },
    });
  }
  const unexpected = Object.keys(args).filter((k) => !names.includes(k));
  if (unexpected.length > 0) {
    throw new PeraError("contract_args_unexpected", `unexpected argument(s) for ${fn}: ${unexpected.join(", ")}`, {
      details: { fn, unexpected, expected: names },
    });
  }
  for (const input of func.inputs) {
    const name = input.name.toString();
    const value = args[name];
    const at = findUnsafeNumber(value, name);
    if (at) {
      throw new PeraError("contract_args_invalid", `${at}: numbers must be safe integers; pass large integers as base-10 strings`, {
        details: { fn, arg: name },
      });
    }
    // The SDK decodes byte strings leniently and never checks a BytesN length; do both here.
    const ty = input.type;
    if (typeof value === "string" && (ty.type === "scSpecTypeBytes" || ty.type === "scSpecTypeBytesN")) {
      const bytes = fromBase64(value);
      const n = ty.type === "scSpecTypeBytesN" ? ty.value.n : null;
      if (!bytes || (n !== null && bytes.length !== n)) {
        throw new PeraError("contract_args_invalid", `argument "${name}" must be base64 of ${n === null ? "the bytes" : `exactly ${n} bytes`}`, {
          details: { fn, arg: name },
        });
      }
    }
  }
  try {
    return spec.funcArgsToScVals(fn, args);
  } catch (e) {
    // Find the argument that does not convert, so the agent can fix exactly that one.
    for (const input of func.inputs) {
      const name = input.name.toString();
      try {
        spec.nativeToScVal(args[name], input.type);
      } catch (inner) {
        throw new PeraError("contract_args_invalid", `argument "${name}" does not match its spec type: ${errorMessage(inner)}`, {
          cause: inner,
          details: { fn, arg: name },
        });
      }
    }
    throw new PeraError("contract_args_invalid", `arguments for ${fn} do not match the spec: ${errorMessage(e)}`, {
      cause: e,
      details: { fn },
    });
  }
}
