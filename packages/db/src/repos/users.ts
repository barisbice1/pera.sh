import { randomUUID } from "node:crypto";
import { PeraError } from "@pera/core";
import type { DbOrTx, Row } from "../client";
import { inTransaction } from "../lock";
import { constraintName, first, iso, isUniqueViolation, str, timeParam } from "../rows";

export interface User {
  id: string;
  privyUserId: string;
  createdAt: string;
}

/** The user's Stellar wallet (plan 5.1). Only the address and Privy's wallet id: no key material. */
export interface Wallet {
  userId: string;
  address: string;
  privyWalletId: string;
  createdAt: string;
}

const toUser = (r: Row): User => ({ id: str(r.id), privyUserId: str(r.privy_user_id), createdAt: iso(r.created_at) });

const toWallet = (r: Row): Wallet => ({
  userId: str(r.user_id),
  address: str(r.address),
  privyWalletId: str(r.privy_wallet_id),
  createdAt: iso(r.created_at),
});

export const getUser = async (db: DbOrTx, id: string): Promise<User | null> => first(db, "select * from users where id = $1", [id], toUser);

export const getUserByPrivyId = async (db: DbOrTx, privyUserId: string): Promise<User | null> =>
  first(db, "select * from users where privy_user_id = $1", [privyUserId], toUser);

/** Finds or creates the user of a Privy user id. Idempotent and race-safe. */
export async function upsertUser(db: DbOrTx, p: { privyUserId: string; now?: Date }): Promise<{ user: User; created: boolean }> {
  const existing = await getUserByPrivyId(db, p.privyUserId);
  if (existing) return { user: existing, created: false };
  const inserted = await first(
    db,
    "insert into users (id, privy_user_id, created_at) values ($1, $2, $3) on conflict (privy_user_id) do nothing returning *",
    [randomUUID(), p.privyUserId, timeParam(p.now ?? new Date())],
    toUser,
  );
  if (inserted) return { user: inserted, created: true };
  // A concurrent bootstrap inserted it between our read and insert.
  const raced = await getUserByPrivyId(db, p.privyUserId);
  if (!raced) throw new PeraError("db_inconsistent", "user disappeared during upsert");
  return { user: raced, created: false };
}

export const getWallet = async (db: DbOrTx, userId: string): Promise<Wallet | null> =>
  first(db, "select * from wallets where user_id = $1", [userId], toWallet);

export const getWalletByAddress = async (db: DbOrTx, address: string): Promise<Wallet | null> =>
  first(db, "select * from wallets where address = $1", [address], toWallet);

export const getWalletByPrivyWalletId = async (db: DbOrTx, privyWalletId: string): Promise<Wallet | null> =>
  first(db, "select * from wallets where privy_wallet_id = $1", [privyWalletId], toWallet);

/**
 * Records the user's Stellar wallet once (one per user). If the user already has one it is returned
 * unchanged, even when `address` differs: the caller decides what a mismatch means. Throws
 * wallet_conflict when the address or Privy wallet id belongs to another user.
 */
export async function ensureWallet(
  db: DbOrTx,
  p: { userId: string; address: string; privyWalletId: string; now?: Date },
): Promise<{ wallet: Wallet; created: boolean }> {
  const existing = await getWallet(db, p.userId);
  if (existing) return { wallet: existing, created: false };
  let inserted: Wallet | null;
  try {
    inserted = await first(
      db,
      `insert into wallets (user_id, address, privy_wallet_id, created_at) values ($1, $2, $3, $4)
       on conflict (user_id) do nothing returning *`,
      [p.userId, p.address, p.privyWalletId, timeParam(p.now ?? new Date())],
      toWallet,
    );
  } catch (e) {
    if (isUniqueViolation(e)) {
      throw new PeraError("wallet_conflict", "this wallet is already linked to another user", {
        cause: e,
        details: { constraint: constraintName(e) },
      });
    }
    throw e;
  }
  if (inserted) return { wallet: inserted, created: true };
  const raced = await getWallet(db, p.userId);
  if (!raced) throw new PeraError("db_inconsistent", "wallet disappeared during insert");
  return { wallet: raced, created: false };
}

export interface BootstrapResult {
  user: User;
  userCreated: boolean;
  wallet: Wallet | null;
  walletCreated: boolean;
}

/**
 * POST /v1/me/bootstrap's database half (plan 5.1): user by Privy id, then the wallet the API verified
 * in Privy, in one transaction. Safe to call on every login.
 */
export async function bootstrapUser(
  db: DbOrTx,
  p: { privyUserId: string; wallet?: { address: string; privyWalletId: string } | null; now?: Date },
): Promise<BootstrapResult> {
  return inTransaction(db, async (tx) => {
    const { user, created: userCreated } = await upsertUser(tx, p);
    if (!p.wallet) return { user, userCreated, wallet: await getWallet(tx, user.id), walletCreated: false };
    const { wallet, created: walletCreated } = await ensureWallet(tx, { userId: user.id, ...p.wallet, now: p.now });
    return { user, userCreated, wallet, walletCreated };
  });
}
