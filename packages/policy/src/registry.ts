import { CCTP, USDC, XLM_SAC } from "@pera/core/constants";

/** Contract ids the fixed rules and the decoder need to know. Soroswap ids come from env (plan 5.4). */
export interface ContractRegistry {
  xlmSac: string;
  usdcSac: string;
  /** Known Stellar Asset Contracts: contract id → "native" or "CODE:ISSUER". Used to verify auth-tree flows. */
  sacAssets: Record<string, string>;
  soroswapRouter: string | null;
  soroswapAggregator: string | null;
  cctpTokenMessengerMinter: string;
}

export function defaultRegistry(opts: { soroswapRouter?: string | null; soroswapAggregator?: string | null; sacAssets?: Record<string, string> } = {}): ContractRegistry {
  return {
    xlmSac: XLM_SAC,
    usdcSac: USDC.sac,
    sacAssets: { [XLM_SAC]: "native", [USDC.sac]: `${USDC.code}:${USDC.issuer}`, ...(opts.sacAssets ?? {}) },
    soroswapRouter: opts.soroswapRouter ?? null,
    soroswapAggregator: opts.soroswapAggregator ?? null,
    cctpTokenMessengerMinter: CCTP.tokenMessengerMinter,
  };
}
