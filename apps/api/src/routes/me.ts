// Adapted from pera-wallet@09cf7f73:apps/api/src/routes/me.ts
// Ported part: GET /v1/me as one wallet view. Changed: no smart account, treasury, float, passkey or EVM
// wallet; the wallet is the owner's Privy Stellar wallet, recorded by POST /v1/me/bootstrap.

/**
 * POST /v1/me/bootstrap and GET /v1/me (plan 5.1, D1.2, D1.4).
 *
 * Bootstrap records the owner's Stellar wallet once, after checking in Privy that it exists, that this
 * Privy user alone owns it and that it carries no additional signer, so the D1 evidence ("a wallet
 * without pera's signer") holds from the first minute. Later calls only report: signer clean-up is
 * the dashboard's decision (plan 5.6). The dashboard calls it on every login.
 *
 * GET /v1/me is the wallet screen. The signer list is read from Privy on every call, never cached. A
 * Privy or Stellar outage blanks only its own section (named in `unavailable`), so the owner still sees
 * the grant and can reach the kill switch.
 */
import { isPeraError, PeraError } from "@pera/core";
import { STELLAR_NETWORK } from "@pera/core/constants";
import { stellarAccountUrl } from "@pera/core/explorer";
import { isGAddress } from "@pera/core/types";
import { advisoryXactLock, ensureWallet, getConfirmedBridgeDestination, getSetting, inTransaction, setSetting } from "@pera/db";
import { STELLAR_CHAIN_TYPE, type PrivyWallet } from "@pera/privy";
import type { Balances } from "@pera/stellar";
import type { DashboardUser, RegisterRoutes, RouteDeps } from "../http/types";
import type { GrantView } from "../services/types";
import { clockDate, loadPolicyView, readBalances, type PolicyView } from "./route-helpers";

export interface SignerView {
  signerId: string;
  policyIds: string[];
  /** pera's key quorum: on the wallet only while the owner allows auto mode. */
  isPera: boolean;
}

export interface OtherChainWallet {
  id: string;
  chainType: string;
  address: string;
}

export interface MeView {
  userId: string;
  network: typeof STELLAR_NETWORK;
  /** The signer id the dashboard adds for auto mode. */
  peraSignerId: string;
  wallet: { address: string; privyWalletId: string; explorer: string } | null;
  /** null without a wallet or while Stellar is unreachable. */
  balances: Balances | null;
  /** Additional signers on the wallet, read from Privy now; null without a wallet or while Privy is unreachable. */
  signers: SignerView[] | null;
  peraSignerPresent: boolean | null;
  /** The user's Privy wallets per chain type, e.g. { stellar: 1 } (D1.4); null while Privy is unreachable. */
  walletsByChain: Record<string, number> | null;
  /** Wallets on other chains: pera opens none, so the dashboard points them out. */
  otherChainWallets: OtherChainWallet[] | null;
  policy: PolicyView;
  grant: GrantView | null;
  bridgeDestination: { evmAddress: string; confirmedAt: string } | null;
  /** Sections that could not be read this time, with the error code. */
  unavailable: { balances?: string; signers?: string; wallets?: string };
}

export interface BootstrapView extends MeView {
  /** true when this call recorded the wallet. */
  walletCreated: boolean;
}

/** Runs an upstream read; a PeraError (Privy or Stellar failure) is reported and yields null, anything else is a bug and throws. */
async function upstream<T>(read: () => Promise<T>, report: (code: string) => void): Promise<T | null> {
  try {
    return await read();
  } catch (e) {
    if (!isPeraError(e)) throw e;
    report(e.code);
    return null;
  }
}

const isStellarWallet = (w: PrivyWallet): boolean => w.chainType === STELLAR_CHAIN_TYPE && isGAddress(w.address);

/**
 * The wallet the first bootstrap records: a Stellar wallet this Privy user alone owns (the gateway sets
 * ownerUserId only when the owner key quorum is exactly one user, so an unresolved owner is refused
 * too), preferring one without additional signers. Throws wallet_missing, wallet_not_owned or
 * wallet_has_signers.
 */
export function chooseBootstrapWallet(wallets: readonly PrivyWallet[], privyUserId: string, peraSignerId: string): PrivyWallet {
  const stellar = wallets.filter(isStellarWallet);
  if (stellar.length === 0) {
    throw new PeraError("wallet_missing", "Privy has no Stellar wallet for this user yet: create it in the dashboard, then bootstrap again.");
  }
  const owned = stellar.filter((w) => w.ownerUserId === privyUserId);
  const first = owned[0];
  if (!first) {
    throw new PeraError("wallet_not_owned", "Privy does not confirm you as the only owner of this Stellar wallet, so pera cannot use it.", {
      details: { walletIds: stellar.map((w) => w.id) },
    });
  }
  const clean = owned.find((w) => w.additionalSigners.length === 0);
  if (clean) return clean;
  throw new PeraError("wallet_has_signers", "This wallet already has additional signers: remove them in the dashboard, then bootstrap again.", {
    details: { walletId: first.id, signers: first.additionalSigners.map((s) => ({ signerId: s.signerId, isPera: s.signerId === peraSignerId })) },
  });
}

const otherChainKey = (userId: string, walletId: string): string => `wallet.other_chain:${userId}:${walletId}`;

/**
 * Emits wallet.other_chain once per wallet id (D1.4: pera opens no wallet on another chain, so one
 * appearing is worth telling the owner). The seen-markers are written under a per-user lock before the
 * events go out, so concurrent logins never both emit. A failed emit is logged and not retried; the
 * wallet stays listed in otherChainWallets on every /v1/me.
 */
async function notifyOtherChainWallets(deps: RouteDeps, userId: string, wallets: readonly OtherChainWallet[]): Promise<OtherChainWallet[]> {
  if (wallets.length === 0) return [];
  const now = clockDate(deps.ctx);
  const unseen = await inTransaction(deps.ctx.db, async (tx) => {
    await advisoryXactLock(tx, `wallet.other_chain:${userId}`);
    const fresh: OtherChainWallet[] = [];
    for (const w of wallets) {
      const key = otherChainKey(userId, w.id);
      if ((await getSetting(tx, key)) !== null) continue;
      // The value is when pera first saw the wallet; only the key's presence matters.
      await setSetting(tx, key, now.toISOString(), now);
      fresh.push(w);
    }
    return fresh;
  });
  for (const w of unseen) {
    try {
      await deps.services.events.emit(userId, "wallet.other_chain", { walletId: w.id, chainType: w.chainType, address: w.address });
    } catch (e) {
      deps.ctx.log.warn({ code: isPeraError(e) ? e.code : "internal", walletId: w.id }, "wallet.other_chain event not emitted");
    }
  }
  return unseen;
}

function countByChain(wallets: readonly PrivyWallet[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const w of wallets) counts[w.chainType] = (counts[w.chainType] ?? 0) + 1;
  return counts;
}

/**
 * The wallet screen for `user`. `listed` is a Privy wallet list this request already read (bootstrap);
 * without it the list is read here, and the wallet's signers always come from a fresh wallets().get.
 */
export async function meView(deps: RouteDeps, user: DashboardUser, listed?: readonly PrivyWallet[]): Promise<MeView> {
  const { ctx, services } = deps;
  const wallet = user.wallet;
  const unavailable: MeView["unavailable"] = {};
  const listedWallet = wallet ? listed?.find((w) => w.id === wallet.privyWalletId) : undefined;
  const [privyWallets, privyWallet, balances, policy, grant, destination] = await Promise.all([
    listed ?? upstream(() => ctx.privy.listWallets(user.privyUserId), (code) => (unavailable.wallets = code)),
    wallet ? (listedWallet ?? upstream(() => ctx.privy.getWallet(wallet.privyWalletId), (code) => (unavailable.signers = code))) : null,
    wallet ? upstream(() => readBalances(ctx, wallet.address), (code) => (unavailable.balances = code)) : null,
    loadPolicyView(ctx, user.userId),
    services.grants.current(user.userId),
    getConfirmedBridgeDestination(ctx.db, user.userId),
  ]);

  const signers = privyWallet
    ? privyWallet.additionalSigners.map((s) => ({ signerId: s.signerId, policyIds: [...s.overridePolicyIds], isPera: s.signerId === ctx.privy.signerId }))
    : null;
  return {
    userId: user.userId,
    network: STELLAR_NETWORK,
    peraSignerId: ctx.privy.signerId,
    wallet: wallet ? { address: wallet.address, privyWalletId: wallet.privyWalletId, explorer: stellarAccountUrl(wallet.address) } : null,
    balances,
    signers,
    peraSignerPresent: signers ? signers.some((s) => s.isPera) : null,
    walletsByChain: privyWallets ? countByChain(privyWallets) : null,
    otherChainWallets: privyWallets
      ? privyWallets.filter((w) => w.chainType !== STELLAR_CHAIN_TYPE).map((w) => ({ id: w.id, chainType: w.chainType, address: w.address }))
      : null,
    policy,
    grant,
    bridgeDestination: destination?.confirmedAt ? { evmAddress: destination.evmAddress.toLowerCase(), confirmedAt: destination.confirmedAt } : null,
    unavailable,
  };
}

/**
 * First call: Privy's list of the user's wallets (every chain, one read) → the Stellar wallet to record
 * → ensureWallet (one wallet per user; a wallet already linked to another user is 409 wallet_conflict).
 * A Privy failure then fails the call: nothing can be recorded unverified. Later calls return the
 * wallet screen. Both report wallets on other chains (wallet.other_chain, once per wallet).
 */
async function bootstrap(deps: RouteDeps, user: DashboardUser): Promise<BootstrapView> {
  const { ctx } = deps;
  let current = user;
  let listed: PrivyWallet[] | undefined;
  let walletCreated = false;
  if (!user.wallet) {
    listed = await ctx.privy.listWallets(user.privyUserId);
    const chosen = chooseBootstrapWallet(listed, user.privyUserId, ctx.privy.signerId);
    const stored = await ensureWallet(ctx.db, { userId: user.userId, address: chosen.address, privyWalletId: chosen.id, now: clockDate(ctx) });
    // A concurrent bootstrap may have stored first; ensureWallet then returns that row, the user's own.
    current = { ...user, wallet: { address: stored.wallet.address, privyWalletId: stored.wallet.privyWalletId } };
    walletCreated = stored.created;
  }
  const view = await meView(deps, current, listed);
  if (view.otherChainWallets) await notifyOtherChainWallets(deps, user.userId, view.otherChainWallets);
  return { walletCreated, ...view };
}

export const registerMeRoutes: RegisterRoutes = (app, deps) => {
  app.post("/v1/me/bootstrap", async (req) => bootstrap(deps, await deps.auth.dashboard(req)));
  app.get("/v1/me", async (req) => meView(deps, await deps.auth.dashboard(req)));
};
