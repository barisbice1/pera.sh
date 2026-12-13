import type { DecodedEffects } from "./effects";

/** The x402 offer pera would pay (from the PAYMENT-REQUIRED header, v2). */
export interface X402Offer {
  scheme: string;
  /** CAIP-2, e.g. "stellar:testnet". */
  network: string;
  /** Asset contract id (USDC SAC for supported offers). */
  asset: string;
  /** Smallest-unit amount. */
  amount: string;
  payTo: string;
  maxTimeoutSeconds: number;
}

/**
 * What a tool knows before building anything (phase "request", plan 5.2/5.3). Steps 3 and 4 of
 * runTool evaluate these: first from the input alone (no outbound request), then again once the
 * read-only intent (402 offer, quote) is known.
 */
export type RequestFacts =
  /** sign: the given XDR decoded statically (no simulation yet). */
  | { tool: "sign"; kind: "transaction"; effects: DecodedEffects }
  | { tool: "sign"; kind: "auth_entry"; effects: DecodedEffects }
  | { tool: "sign"; kind: "message"; message: string }
  | { tool: "write"; contract: string; fn: string }
  | {
      tool: "swap";
      assetIn: string;
      assetOut: string;
      amountIn: string;
      slippageBps: number;
      /** Filled once the quote is read (route chosen, quoted minimum output). */
      quote: { route: "soroswap" | "classic"; amountIn: string; minOut: string } | null;
    }
  /** destination: the EVM address the assistant passed, if any (normalised lower-case). */
  | { tool: "bridge"; amount: string; destination: string | null }
  /** host: lower-case punycode host of url. offer: filled once the 402 is read. */
  | { tool: "pay"; url: string; host: string; offer: X402Offer | null };
