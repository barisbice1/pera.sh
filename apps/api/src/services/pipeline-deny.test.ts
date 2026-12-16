import { PeraError, USDC } from "@pera/core";
import { RULES } from "@pera/policy";
import { validateClassicSwapXdr, validateSoroswapXdr, validateTrustlineXdr, type ValidationProblem } from "@pera/swap";
import { AGGREGATOR, OTHER_CONTRACT, OWNER, ROUTER, STRANGER, classicTx, swapTx } from "@pera/swap/testing";
import { Asset, Operation } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import { xdrRejected } from "../tools/swap-intent";
import { pipelineDeny } from "./pipeline-deny";

const IDS = { owner: OWNER, routerId: ROUTER, aggregatorId: AGGREGATOR };
const USDC_ASSET = new Asset(USDC.code, USDC.issuer);

/** The error the swap tool throws for what a validator refused (swap-intent's xdrRejected). */
function rejected(step: "swap" | "trustline", r: { ok: true } | { ok: false; problems: ValidationProblem[] }): PeraError {
  if (r.ok) throw new Error("expected the validator to refuse the transaction");
  return xdrRejected(step, r.problems);
}

const strictSend = (destination: string) =>
  Operation.pathPaymentStrictSend({ sendAsset: Asset.native(), sendAmount: "10", destination, destAsset: USDC_ASSET, destMin: "23", path: [] });

describe("pipelineDeny", () => {
  it("denies a URL the pay guard refused with pay_url_blocked, at every stage", () => {
    for (const stage of ["url", "connect", "response"]) {
      const e = new PeraError("pay_url_blocked", `refused at ${stage}.`, { details: { stage, reason: "test" } });
      expect(pipelineDeny(e)).toEqual({ verdict: "deny", rule: "pay_url_blocked", reason: `${RULES.pay_url_blocked.text} refused at ${stage}.` });
    }
  });

  it("denies a swap route paying anyone but the owner with the fixed rule swap_recipient_not_owner (D1.8f)", () => {
    const cases: [string, PeraError][] = [
      ["Soroswap router, to = stranger", rejected("swap", validateSoroswapXdr(swapTx({ kind: "router", recipient: STRANGER }), IDS))],
      ["Soroswap aggregator, user = stranger", rejected("swap", validateSoroswapXdr(swapTx({ kind: "aggregator", recipient: STRANGER }), IDS))],
      ["classic path payment to a stranger", rejected("swap", validateClassicSwapXdr(classicTx({ ops: [strictSend(STRANGER)] }), { owner: OWNER }))],
      // Other problems next to a foreign recipient do not hide it.
      ["stranger as source and recipient", rejected("swap", validateSoroswapXdr(swapTx({ kind: "router", source: STRANGER, recipient: STRANGER }), IDS))],
    ];
    for (const [name, e] of cases) {
      const codes = (e.details?.["problems"] as { code: string }[]).map((p) => p.code);
      expect(codes.some((c) => c === "recipient_not_owner" || c === "destination_not_owner"), name).toBe(true);
      expect(pipelineDeny(e), name).toEqual({ verdict: "deny", rule: "swap_recipient_not_owner", reason: `${RULES.swap_recipient_not_owner.text} ${e.message}` });
      expect(e.message, name).toContain(STRANGER);
    }
  });

  it("denies any other refused swap transaction with swap_xdr_rejected", () => {
    const changeTrust = Operation.changeTrust({ asset: USDC_ASSET });
    const cases: [string, PeraError][] = [
      ["another contract", rejected("swap", validateSoroswapXdr(swapTx({ kind: "router", contract: OTHER_CONTRACT }), IDS))],
      ["another source", rejected("swap", validateSoroswapXdr(swapTx({ kind: "router", source: STRANGER }), IDS))],
      ["an extra operation", rejected("swap", validateSoroswapXdr(swapTx({ kind: "router", extraOps: [changeTrust] }), IDS))],
      ["address credentials", rejected("swap", validateSoroswapXdr(swapTx({ kind: "router", auth: "address" }), IDS))],
      ["a trustline from another account", rejected("trustline", validateTrustlineXdr(classicTx({ source: STRANGER, ops: [changeTrust] }), { owner: OWNER }))],
      ["no problem list", new PeraError("swap_xdr_rejected", "pera refused the swap transaction.")],
    ];
    for (const [name, e] of cases) {
      expect(pipelineDeny(e), name).toEqual({ verdict: "deny", rule: "swap_xdr_rejected", reason: `${RULES.swap_xdr_rejected.text} ${e.message}` });
    }
  });

  it("is no decision for any other error", () => {
    for (const e of [
      new PeraError("pay_timeout", "No response within 5000 ms."),
      new PeraError("soroswap_unavailable", "Routing unavailable"),
      new PeraError("signer_removed", "gone"),
      new Error("pay_url_blocked"),
      { code: "swap_xdr_rejected", details: { problems: [{ code: "recipient_not_owner" }] } },
      undefined,
    ]) {
      expect(pipelineDeny(e)).toBeNull();
    }
  });
});
