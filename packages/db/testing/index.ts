/**
 * Test helpers for any package that needs a database: a migrated in-memory PGlite and small fixtures.
 * Test-only (the no-custody check treats packages/<name>/testing/** as test code).
 */
import { randomBytes, randomUUID } from "node:crypto";
import { openDb, type Db, type DbOrTx } from "../src/client";
import { migrate } from "../src/migrate";
import { createAgentToken, type AgentToken } from "../src/repos/agent-tokens";
import { createOperation, type NewOperation, type Operation } from "../src/repos/operations";
import { bootstrapUser, type User, type Wallet } from "../src/repos/users";

/**
 * Timeout for the beforeAll that calls openTestDb(): PGlite start-up (WASM + initdb) takes about a second
 * alone but well over vitest's default 10 s hook timeout when many test files start at once.
 */
export const TEST_DB_TIMEOUT_MS = 60_000;

/** Fresh in-memory PGlite with every migration applied. Close it in afterAll. */
export async function openTestDb(): Promise<Db> {
  const db = await openDb();
  await migrate(db);
  return db;
}

const BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

function crc16xmodem(bytes: Uint8Array): number {
  let crc = 0;
  for (const byte of bytes) {
    crc ^= byte << 8;
    for (let i = 0; i < 8; i++) crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
  }
  return crc;
}

function base32(bytes: Uint8Array): string {
  let out = "";
  let bits = 0;
  let value = 0;
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += BASE32[(value << (5 - bits)) & 31];
  return out;
}

/** A checksum-valid Stellar account id (G…) for random public-key bytes. No key pair is involved. */
export function randomGAddress(): string {
  const payload = new Uint8Array(35);
  payload[0] = 6 << 3; // StrKey version byte for ed25519 public keys
  payload.set(randomBytes(32), 1);
  const crc = crc16xmodem(payload.subarray(0, 33));
  payload[33] = crc & 0xff;
  payload[34] = crc >> 8;
  return base32(payload);
}

/** A user with a Stellar wallet (unless wallet: false). */
export async function seedUser(db: DbOrTx, opts: { wallet?: boolean; now?: Date } = {}): Promise<{ user: User; wallet: Wallet | null }> {
  const { user, wallet } = await bootstrapUser(db, {
    privyUserId: `did:privy:${randomUUID()}`,
    wallet: opts.wallet === false ? null : { address: randomGAddress(), privyWalletId: `wallet-${randomUUID()}` },
    now: opts.now,
  });
  return { user, wallet };
}

export async function seedAgentToken(db: DbOrTx, userId: string, name = "test agent"): Promise<{ token: AgentToken; secret: string }> {
  return createAgentToken(db, { userId, name });
}

/** The rejection reason of a promise that must fail (throws if it resolves), e.g. to read sqlState(e). */
export async function rejection(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (e) {
    return e;
  }
  throw new Error("expected the promise to reject");
}

/** An operation with sensible defaults (pay, a demo URL, a reason). */
export async function seedOperation(db: DbOrTx, p: Partial<NewOperation> & { userId: string }): Promise<Operation> {
  const { operation } = await createOperation(db, {
    tool: "pay",
    request: { url: "https://demo.example.com/weather" },
    reason: "test call",
    ...p,
  });
  return operation;
}
