import type { AppContext } from "./context";
import type { ApiEnv } from "./env";

/**
 * The production AppContext from the environment: Postgres or PGlite (migrated), the Privy gateway
 * (@pera/privy reads its own variables), the real Stellar gateway, the contract registry (USDC/XLM
 * SACs, Soroswap ids from env, CCTP TMM), the Soroswap client (null without a key), Iris, the
 * guarded pay fetch. Placeholder until implemented.
 */
export async function createAppContext(_env: ApiEnv): Promise<AppContext> {
  throw new Error("createAppContext: not implemented");
}
