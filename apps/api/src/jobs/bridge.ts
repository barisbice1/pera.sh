import type { AppContext } from "../context";
import type { Services } from "../services/types";

/**
 * Every 5 s (plan 5.7): bridge_transfers the relayer minted (or failed) and the API has not
 * announced yet → operation result and chain_txs updated, SSE bridge.minted. Returns how many.
 * Placeholder until implemented.
 */
export async function notifyBridgeTransfers(_ctx: AppContext, _services: Services): Promise<number> {
  return 0;
}
