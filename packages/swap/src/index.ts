// A path: Soroswap Aggregator API (quote → build → validate → owner signs).
export {
  createSoroswapClient,
  isSoroswapFallbackError,
  sharedSoroswapQueue,
  SoroswapActionRequiredError,
  SOROSWAP_BASE_URL,
  SOROSWAP_MIN_INTERVAL_MS,
  SOROSWAP_NETWORK,
  SOROSWAP_PROTOCOLS,
  SOROSWAP_TIMEOUT_MS,
  SOROSWAP_XDR_VALIDITY_SECONDS,
  type Quote,
  type QuoteRequest,
  type QuoteRoute,
  type SoroswapClient,
  type SoroswapClientOptions,
  type SoroswapContractName,
  type SoroswapToken,
} from "./soroswap-client";
export { capInclusionFee, SOROSWAP_MAX_INCLUSION_FEE } from "./soroswap-fee";
export { validateSoroswapXdr, type SoroswapXdrOptions, type SoroswapXdrProblemCode, type SoroswapXdrResult } from "./validate-soroswap";
export { SOROSWAP_SWAP_ENTRYPOINTS, findSwapEntrypoint, type SoroswapContractKind, type SwapEntrypoint } from "./soroswap-abi";
export { loadSoroswapContracts, resolveSoroswapToken, type SoroswapContracts } from "./soroswap-contracts";
export { SoroswapEnvSchema, SoroswapEnvShape, soroswapConfigFromEnv, type SoroswapConfig } from "./config";

// B path: classic path payment over the SDEX.
export { findStrictSendPaths, type StrictSendPath, type StrictSendQuery } from "./classic-paths";
export { buildPathPaymentTx, CLASSIC_SWAP_TIMEOUT_SECONDS, type PathPaymentTxParams, type UnsignedTx } from "./classic-tx";
export { validateClassicSwapXdr, validateTrustlineXdr, type ClassicXdrProblemCode } from "./validate-classic";

// Shared.
export { assetContractId, horizonAssetName, resolveSwapAsset, toClassicAsset, type SwapAsset } from "./assets";
export { BPS_DENOMINATOR, DEFAULT_SLIPPAGE_BPS, assertSlippageBps, computeDestMin } from "./slippage";
export { createRequestQueue, type RequestQueue, type RequestQueueOptions } from "./queue";
export type { FetchFn } from "./http";
export type { SigningFacts, ValidationProblem, ValidationResult } from "./validation";
