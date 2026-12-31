/**
 * swap tool (plan 5.4 swap; D2.4, D1.8f): sell an exact amount of one testnet asset for another,
 * delivered to the owner's own wallet. A path: Soroswap aggregator API (quote → build → validate →
 * read-only simulation). B path: classic path payment on the SDEX when Soroswap is not configured,
 * fails, times out or has no route. Either route may start with a trustline step for the asset
 * being bought. The policy sees the facts (assets, exact input, slippage, quoted minimum) and every
 * step's effects with its minimum output (plan 5.2 condition q).
 */
import { fromStroops } from "@pera/core/amount";
import { PeraError } from "@pera/core/errors";
import type { JsonValue } from "@pera/policy";
import { buildClassicSwap, holdFloor, resolveClassic } from "./swap-classic";
import { shortId } from "./swap-card";
import { swapBase, swapInputSchema, type SwapInput } from "./swap-input";
import { STEP_TRUSTLINE, intentMinOut, swapFacts, swapSteps, type SwapIntent } from "./swap-intent";
import { buildSoroswapSwap, resolveSoroswap, soroswapSetup, type SwapFallback } from "./swap-soroswap";
import { buildTrustlineStep } from "./swap-trustline";
import { txExplorerUrl } from "./steps";
import type { StepOutcome, ToolDefinition } from "./types";

const DESCRIPTION = [
  "Swap an exact amount of one Stellar testnet asset for another, into the owner's own wallet.",
  'asset_in / asset_out: "XLM", "USDC" (Circle testnet USDC) or a token contract id (C…). amount: decimal amount of asset_in, at most 7 places.',
  "slippage_bps: 1-10000, default 50 (0.5%); above 500 the owner always decides.",
  "Routes through the Soroswap aggregator when it can, otherwise a classic path payment on the Stellar DEX; may add a trustline step for the asset bought.",
  "There is no recipient: the output only ever goes to the owner's wallet. The owner's policy decides (ask, auto inside an active grant, or deny).",
  "Returns the route, the amounts (sold, minimum received) and the transaction hashes with explorer links.",
].join(" ");

/** The swap's own transaction hash among the outcomes (the last step), and every hash in order. */
function hashesOf(outcomes: readonly StepOutcome[]): { swap: string | null; trustline: string | null; all: string[] } {
  const txs = outcomes.flatMap((o) => o.chainTxs);
  return {
    swap: txs.find((t) => t.kind === "swap")?.hash ?? null,
    trustline: txs.find((t) => t.kind === "trustline")?.hash ?? null,
    all: txs.map((t) => t.hash),
  };
}

/** min_out the swap step actually signed (a rebuild may have quoted again), else the intent's. */
function signedMinOut(intent: SwapIntent, outcomes: readonly StepOutcome[]): string {
  const result = outcomes[outcomes.length - 1]?.result;
  const value = result !== null && typeof result === "object" && !Array.isArray(result) ? result["min_out"] : undefined;
  return typeof value === "string" ? value : fromStroops(intentMinOut(intent));
}

export const swapTool: ToolDefinition<SwapInput, SwapIntent> = {
  name: "swap",
  title: "Swap",
  description: DESCRIPTION,
  input: swapInputSchema,

  requestFacts(input, tctx) {
    return swapFacts(swapBase(input, tctx.app.registry), null);
  },

  async resolve(input, tctx) {
    const base = swapBase(input, tctx.app.registry);
    const setup = soroswapSetup(tctx);
    let fallback: SwapFallback | null = null;
    if (setup !== null) {
      const a = await resolveSoroswap(setup, base, tctx);
      if ("intent" in a) return { intent: a.intent, facts: swapFacts(base, { route: "soroswap", minOut: a.intent.quote.minOut }) };
      fallback = a.fallback;
      tctx.app.log.info({ operationId: tctx.operationId, code: fallback.code }, "swap: Soroswap not usable, trying the classic path");
    }
    const intent = await resolveClassic(base, tctx, fallback);
    return { intent, facts: swapFacts(base, { route: "classic", minOut: intent.destMin }) };
  },

  hold(fresh, shown) {
    if (fresh.intent.route !== "classic" || shown.tool !== "swap" || shown.quote?.route !== "classic") return fresh;
    const intent = holdFloor(fresh.intent, shown.quote.minOut);
    return { intent, facts: swapFacts(intent, { route: "classic", minOut: intent.destMin }) };
  },

  steps: swapSteps,

  async build(intent, index, done, tctx) {
    const label = swapSteps(intent)[index];
    if (label === undefined) throw new PeraError("invalid_step", `the swap has no step ${index}`);
    if (done.length < index || done.slice(0, index).some((o) => o.status !== "succeeded")) {
      throw new PeraError("invalid_step", `step ${index} of the swap runs only after the earlier steps succeeded`);
    }
    if (label === STEP_TRUSTLINE) return buildTrustlineStep(intent, tctx);
    return intent.route === "soroswap" ? buildSoroswapSwap(intent, index, tctx) : buildClassicSwap(intent, tctx);
  },

  cardTitle(intent) {
    return `Swap ${intent.amount} ${shortId(intent.labelIn)} for ${shortId(intent.labelOut)} (${intent.route})`;
  },

  finish(intent, outcomes) {
    const hashes = hashesOf(outcomes);
    const result: { [key: string]: JsonValue } = {
      route: intent.route,
      asset_in: intent.labelIn,
      asset_out: intent.labelOut,
      amount_in: intent.amount,
      min_out: signedMinOut(intent, outcomes),
      hash: hashes.swap,
      explorer: hashes.swap === null ? null : txExplorerUrl(hashes.swap),
      trustline_hash: hashes.trustline,
      tx_hashes: hashes.all,
    };
    return { status: "succeeded", result };
  },
};
