// Adapted from pera-wallet@09cf7f73:packages/core/src/constants.ts
// Removed: TR anchor, OpenZeppelin smart account, DefIndex and the CCTP forwarder (out of scope in the SOW).

/** Stellar testnet. pera never builds, hashes or signs for another network (SOW §4.1). */
export const NETWORK_PASSPHRASE = "Test SDF Network ; September 2015";
/** CAIP-2 id of Stellar testnet, as used by x402 and in grant rules. */
export const STELLAR_NETWORK = "stellar:testnet" as const;
export const RPC_URL = "https://soroban-testnet.stellar.org";
export const HORIZON_URL = "https://horizon-testnet.stellar.org";
export const FRIENDBOT_URL = "https://friendbot.stellar.org";

/** Stellar assets use 7 decimals ("stroops"). */
export const STELLAR_DECIMALS = 7;
/** Average ledger close time, used to convert between ledgers and wall-clock time. */
export const LEDGER_SECONDS = 5;
/** Classic base fee per operation, in stroops. */
export const BASE_FEE_STROOPS = 100;

/** Native XLM's Stellar Asset Contract on testnet: Asset.native().contractId(NETWORK_PASSPHRASE). */
export const XLM_SAC = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";

/** Circle testnet USDC on Stellar; the CCTP TokenMessengerMinter burns exactly this asset. */
export const USDC = {
  code: "USDC",
  issuer: "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5",
  sac: "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA",
  decimals: 7,
} as const;

/** Circle CCTP V2: Stellar testnet (domain 27) → Base Sepolia (domain 6). */
export const CCTP = {
  stellarDomain: 27,
  baseSepoliaDomain: 6,
  tokenMessengerMinter: "CDNG7HXAPBWICI2E3AUBP3YZWZELJLYSB6F5CC7WLDTLTHVM74SLRTHP",
  messageTransmitter: "CBJ6MTCKKZG73PMDZCJMSFRD7DQEMI4FKDH7CGDSV4W6FHCRBCQAVVJY",
  irisUrl: "https://iris-api-sandbox.circle.com",
  /** Stellar is not a Fast Transfer source; standard finality (2000) is attested within seconds. */
  minFinalityThreshold: 2000,
} as const;

export const BASE_SEPOLIA_CAIP2 = "eip155:84532" as const;
export const BASE_SEPOLIA = {
  chainId: 84532,
  usdc: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
  messageTransmitterV2: "0xE737e5cEBEEBa77EFE34D4aa090756590b1CE275",
  usdcDecimals: 6,
} as const;

export const X402 = {
  /** Public facilitator, no API key; submits the payment and pays the network fee. */
  defaultFacilitator: "https://www.x402.org/facilitator",
  /** Fallback facilitator (needs an API key). */
  ozFacilitatorTestnet: "https://channels.openzeppelin.com/x402/testnet",
} as const;
