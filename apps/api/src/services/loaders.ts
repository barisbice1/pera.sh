/**
 * Reads the pieces evaluate() needs (plan 5.2/5.3). Shared by the pipeline, approvals, grants and
 * the dashboard routes so every caller sees the same policy, grant and chain state.
 */
import { PeraError } from "@pera/core";
import { getConfirmedBridgeDestination, getGrantForEvaluation, getLatestPolicy, getWallet, rollingUsage, type DbOrTx } from "@pera/db";
import { defaultPolicy, GrantRulesSchema, PolicySchema, type ChainState, type GrantState, type Policy } from "@pera/policy";
import type { AppContext } from "../context";
import type { OwnerWallet } from "../tools/types";

/** The user's Stellar wallet; PeraError("wallet_missing") (409) before POST /v1/me/bootstrap. */
export async function loadOwner(ctx: AppContext, userId: string, db: DbOrTx = ctx.db): Promise<OwnerWallet> {
  const w = await getWallet(db, userId);
  if (!w) throw new PeraError("wallet_missing", "The user has no Stellar wallet yet: open the dashboard once to create it.");
  return { userId, address: w.address, privyWalletId: w.privyWalletId };
}

/** The default policy for this deployment (plan 5.2: demo contract and demo resource host allowed). */
export function deploymentDefaultPolicy(ctx: AppContext): Policy {
  const demoResourceHost = ctx.env.DEMO_RESOURCE_URL ? new URL(ctx.env.DEMO_RESOURCE_URL).hostname : undefined;
  return defaultPolicy({
    ...(ctx.env.DEMO_CONTRACT_ID ? { demoContractId: ctx.env.DEMO_CONTRACT_ID } : {}),
    ...(demoResourceHost ? { demoResourceHost } : {}),
  });
}

/**
 * The stored policy (latest version, or the deployment default) with bridgeDestination taken only
 * from the confirmed SEP-53 registration: the stored rules never set it (plan 5.2 D1.8g).
 */
export async function loadPolicy(ctx: AppContext, userId: string, db: DbOrTx = ctx.db): Promise<Policy> {
  const [stored, destination] = await Promise.all([getLatestPolicy(db, userId), getConfirmedBridgeDestination(db, userId)]);
  const base = stored ? PolicySchema.parse(stored.rules) : deploymentDefaultPolicy(ctx);
  return { ...base, bridgeDestination: destination ? (destination.evmAddress.toLowerCase() as Policy["bridgeDestination"]) : null };
}

/** The grant that decides auto: recorded/active first, else newest ended, else newest draft. */
export async function loadGrantState(ctx: AppContext, userId: string, db: DbOrTx = ctx.db): Promise<GrantState | null> {
  return (await loadGrant(ctx, userId, db))?.state ?? null;
}

/** The evaluated grant with the row fields the pipeline acts on (grants.end needs the id). */
export interface LoadedGrant {
  id: string;
  /** The stored hash, only to notice that the on-chain record changed; evaluate() recomputes its own. */
  rulesHash: string;
  state: GrantState;
}

/** loadGrantState plus the grant's id and stored hash; null when there is no grant or its rules no longer parse. */
export async function loadGrant(ctx: AppContext, userId: string, db: DbOrTx = ctx.db): Promise<LoadedGrant | null> {
  const g = await getGrantForEvaluation(db, userId);
  if (!g) return null;
  const rules = GrantRulesSchema.safeParse(g.rules);
  // Stored rules that no longer parse can never allow; treat the grant as ended for the policy.
  if (!rules.success) return null;
  return { id: g.id, rulesHash: g.rulesHash, state: { rules: rules.data, status: g.status, endReason: g.endReason } };
}

/**
 * pera.grant (Horizon, uncached) and the latest ledger (plan 5.3 step 5). Only read when an active
 * grant exists; without one evaluate() never reaches the allow conditions.
 */
export async function readChainState(ctx: AppContext, owner: OwnerWallet, ledgerHint?: number): Promise<ChainState> {
  const [grantHash, ledger] = await Promise.all([
    ctx.stellar.grantRecordHex(owner.address),
    ledgerHint !== undefined ? Promise.resolve(ledgerHint) : ctx.stellar.latestLedger().then((l) => l.sequence),
  ]);
  return { grantHash, ledger };
}

/** Rolling 24-hour usage per asset (reserved + settled + unknown), stroop strings. */
export const loadUsage = (ctx: AppContext, userId: string, db: DbOrTx = ctx.db): Promise<Record<string, string>> =>
  rollingUsage(db, userId, new Date(ctx.clock.now()));
