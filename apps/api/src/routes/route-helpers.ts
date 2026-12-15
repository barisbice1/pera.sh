/**
 * What the dashboard route modules share: the API clock as a Date, the balance read and the policy
 * view. Route-level error codes (wallet_has_signers, owner_tx_not_allowed, …) get their HTTP status
 * from http/errors.ts like every other code.
 */
import { BASE_SEPOLIA_CAIP2 } from "@pera/core/constants";
import { baseTxUrl, stellarTxUrl } from "@pera/core/explorer";
import { getLatestPolicy } from "@pera/db";
import type { Policy } from "@pera/policy";
import type { Balances } from "@pera/stellar";
import type { AppContext } from "../context";
import { loadPolicy } from "../services/loaders";

/** The API's clock as a Date (repositories take `now`). */
export const clockDate = (ctx: AppContext): Date => new Date(ctx.clock.now());

/**
 * Token contracts the wallet screen reads besides XLM and trustlines: Circle's USDC SAC, and Soroswap's
 * SEP-41 test USDC (SOROSWAP_USDC_ID, a different token despite the name) when the deployment sets it.
 */
export function balanceTokens(ctx: AppContext): string[] {
  const soroswapUsdc = ctx.env.SOROSWAP_USDC_ID;
  return soroswapUsdc && soroswapUsdc !== ctx.registry.usdcSac ? [ctx.registry.usdcSac, soroswapUsdc] : [ctx.registry.usdcSac];
}

/** Fresh balances of the owner's account: XLM, every trustline and the balanceTokens. */
export const readBalances = (ctx: AppContext, address: string): Promise<Balances> => ctx.stellar.balances(address, { tokens: balanceTokens(ctx) });

export interface PolicyView {
  /** Stored version (1, 2, …); 0 while the deployment default applies (the owner never saved one). */
  version: number;
  /** The policy in force; bridgeDestination comes from the confirmed SEP-53 registration only. */
  policy: Policy;
}

/**
 * The policy exactly as the pipeline sees it (loadPolicy) with its stored version. A PUT landing
 * between the two reads can pair version N with policy N+1 for that one response; PUT itself answers
 * from the row it inserted.
 */
export async function loadPolicyView(ctx: AppContext, userId: string): Promise<PolicyView> {
  const [record, policy] = await Promise.all([getLatestPolicy(ctx.db, userId), loadPolicy(ctx, userId)]);
  return { version: record?.version ?? 0, policy };
}

/** Explorer link of a chain_txs hash: stellar.expert for testnet, Basescan for Base Sepolia mints. */
export const chainTxExplorer = (network: string, hash: string): string => (network === BASE_SEPOLIA_CAIP2 ? baseTxUrl(hash) : stellarTxUrl(hash));
