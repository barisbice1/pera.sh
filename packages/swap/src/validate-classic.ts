import { PeraError, isGAddress } from "@pera/core";
import { Asset } from "@stellar/stellar-sdk";
import { type ValidationProblem, type ValidationResult, decodeTransaction, signingFacts } from "./validation";

export type ClassicXdrProblemCode =
  | "invalid_xdr"
  | "fee_bump"
  | "source_not_owner"
  | "op_source_not_owner"
  | "op_not_allowed"
  | "destination_not_owner"
  | "no_path_payment"
  | "trustline_not_allowed"
  | "op_count";

const PAYMENT_OPS = new Set(["payment", "pathPaymentStrictSend", "pathPaymentStrictReceive"]);

/**
 * Checks a classic swap tx (plan 5.4, B path): the source is the owner, no operation has a foreign
 * source, every payment and path payment pays the owner, and only those plus changeTrust appear.
 * A changeTrust may only open a trustline (never remove one) for an asset the swap delivers.
 */
export function validateClassicSwapXdr(txXdr: string, opts: { owner: string }): ValidationResult<ClassicXdrProblemCode> {
  if (!isGAddress(opts.owner)) throw new PeraError("swap_invalid_input", "owner must be a G… account");
  const decoded = decodeTransaction(txXdr);
  if ("problem" in decoded) return { ok: false, problems: [decoded.problem] };
  const { tx } = decoded;
  const problems: ValidationProblem<ClassicXdrProblemCode>[] = [];
  if (tx.source !== opts.owner) problems.push({ code: "source_not_owner", message: `transaction source ${tx.source} is not the owner` });
  const delivered: Asset[] = [];
  const trustlines: { index: number; asset: Asset }[] = [];
  tx.operations.forEach((op, i) => {
    if (op.source !== undefined && op.source !== opts.owner) {
      problems.push({ code: "op_source_not_owner", message: `operation ${i} source ${op.source} is not the owner` });
    }
    switch (op.type) {
      case "payment":
      case "pathPaymentStrictSend":
      case "pathPaymentStrictReceive":
        if (op.destination !== opts.owner) {
          problems.push({ code: "destination_not_owner", message: `operation ${i} (${op.type}) pays ${op.destination}, not the owner` });
        }
        delivered.push(op.type === "payment" ? op.asset : op.destAsset);
        break;
      case "changeTrust":
        if (!(op.line instanceof Asset) || op.line.isNative()) {
          problems.push({ code: "trustline_not_allowed", message: `operation ${i} changes a trustline that is not a classic asset` });
        } else if (Number(op.limit) === 0) {
          problems.push({ code: "trustline_not_allowed", message: `operation ${i} removes the trustline for ${op.line.toString()}` });
        } else {
          trustlines.push({ index: i, asset: op.line });
        }
        break;
      default:
        problems.push({ code: "op_not_allowed", message: `operation ${i} is ${op.type}; a classic swap only has changeTrust and path payments` });
    }
  });
  if (!tx.operations.some((op) => PAYMENT_OPS.has(op.type) && op.type !== "payment")) {
    problems.push({ code: "no_path_payment", message: "the transaction contains no path payment" });
  }
  for (const t of trustlines) {
    if (!delivered.some((a) => a.equals(t.asset))) {
      problems.push({ code: "trustline_not_allowed", message: `operation ${t.index} opens a trustline for ${t.asset.toString()}, which the swap does not deliver` });
    }
  }
  return problems.length > 0 ? { ok: false, problems } : { ok: true, ...signingFacts(tx) };
}

/**
 * Checks the prerequisite changeTrust tx Soroswap returns with a 428 CREATE_TRUSTLINE: the owner's
 * own tx with exactly one changeTrust that opens a trustline (for `asset` when given).
 */
export function validateTrustlineXdr(txXdr: string, opts: { owner: string; asset?: Asset }): ValidationResult<ClassicXdrProblemCode> {
  if (!isGAddress(opts.owner)) throw new PeraError("swap_invalid_input", "owner must be a G… account");
  const decoded = decodeTransaction(txXdr);
  if ("problem" in decoded) return { ok: false, problems: [decoded.problem] };
  const { tx } = decoded;
  const problems: ValidationProblem<ClassicXdrProblemCode>[] = [];
  if (tx.source !== opts.owner) problems.push({ code: "source_not_owner", message: `transaction source ${tx.source} is not the owner` });
  if (tx.operations.length !== 1) problems.push({ code: "op_count", message: `expected exactly one operation, got ${tx.operations.length}` });
  const op = tx.operations[0];
  if (op) {
    if (op.source !== undefined && op.source !== opts.owner) {
      problems.push({ code: "op_source_not_owner", message: `operation source ${op.source} is not the owner` });
    }
    if (op.type !== "changeTrust") {
      problems.push({ code: "op_not_allowed", message: `operation is ${op.type}, not changeTrust` });
    } else if (!(op.line instanceof Asset) || op.line.isNative() || Number(op.limit) === 0) {
      problems.push({ code: "trustline_not_allowed", message: "the operation does not open a trustline for a classic asset" });
    } else if (opts.asset && !op.line.equals(opts.asset)) {
      problems.push({ code: "trustline_not_allowed", message: `trustline is for ${op.line.toString()}, expected ${opts.asset.toString()}` });
    }
  }
  return problems.length > 0 ? { ok: false, problems } : { ok: true, ...signingFacts(tx) };
}
