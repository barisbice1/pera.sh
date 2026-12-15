// Adapted from pera-wallet@09cf7f73:apps/resource-server/src/index.ts (the boot-time trustline check).
import { HORIZON_URL, USDC } from "@pera/core";

/**
 * Whether the merchant can receive testnet USDC: settlement of every payment fails without a USDC
 * trustline, so the server says so at startup. "unknown" when Horizon cannot be asked.
 */
export type MerchantTrustline = "ok" | "missing" | "no_account" | "unknown";

const HORIZON_TIMEOUT_MS = 8_000;

interface HorizonBalance {
  asset_code?: unknown;
  asset_issuer?: unknown;
}

export async function checkMerchantTrustline(address: string, opts: { horizonUrl?: string; fetch?: typeof fetch } = {}): Promise<MerchantTrustline> {
  const base = (opts.horizonUrl ?? HORIZON_URL).replace(/\/+$/, "");
  try {
    const res = await (opts.fetch ?? fetch)(`${base}/accounts/${encodeURIComponent(address)}`, { signal: AbortSignal.timeout(HORIZON_TIMEOUT_MS) });
    if (res.status === 404) return "no_account";
    if (!res.ok) return "unknown";
    const body = (await res.json()) as { balances?: unknown };
    if (!Array.isArray(body.balances)) return "unknown";
    const balances = body.balances as HorizonBalance[];
    return balances.some((b) => b.asset_code === USDC.code && b.asset_issuer === USDC.issuer) ? "ok" : "missing";
  } catch {
    return "unknown";
  }
}
