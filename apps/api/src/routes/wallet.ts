/**
 * POST /v1/wallet/fund (plan 6.1): Friendbot gives a new testnet account its first 10,000 XLM. The
 * account exists on chain only after this, so the dashboard offers it right after bootstrap.
 */
import type { Balances } from "@pera/stellar";
import { requireWallet } from "../http/auth";
import type { RegisterRoutes } from "../http/types";
import { readBalances } from "./route-helpers";

export interface FundView {
  address: string;
  /** true when the account already existed: Friendbot was not called and no event was emitted. */
  alreadyFunded: boolean;
  /** Read after funding. */
  balances: Balances;
}

export const registerWalletRoutes: RegisterRoutes = (app, { ctx, services, auth }) => {
  app.post("/v1/wallet/fund", async (req): Promise<FundView> => {
    const owner = requireWallet(await auth.dashboard(req));
    // Checked first so wallet.funded means "funded now"; Friendbot itself treats a funded account as success.
    const alreadyFunded = await ctx.stellar.accountExists(owner.address);
    if (!alreadyFunded) {
      await ctx.stellar.friendbot(owner.address);
      await services.events.emit(owner.userId, "wallet.funded", { address: owner.address });
    }
    return { address: owner.address, alreadyFunded, balances: await readBalances(ctx, owner.address) };
  });
};
