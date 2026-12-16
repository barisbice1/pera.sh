import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { openTestDb, rejection, seedOperation, seedUser, TEST_DB_TIMEOUT_MS } from "../testing";
import type { Db, Tx } from "./client";
import {
  createApprovedOnlyTransfer,
  getBridgeTransfer,
  listBurnedTransfers,
  markTransferBurned,
  markTransferFailed,
  markTransferMinted,
  markTransferNotified,
  recordMintSent,
  recordTransferAttempt,
} from "./repos/bridge-transfers";
import { sqlState } from "./rows";

// sql/relayer-role.sql is run by hand with psql; here psql's :'relayer_password' substitution is emulated.
const ROLE_SQL = readFileSync(fileURLToPath(new URL("../sql/relayer-role.sql", import.meta.url)), "utf8");

let db: Db;
let userId: string;
beforeAll(async () => {
  db = await openTestDb();
  expect(ROLE_SQL).toContain(":'relayer_password'");
  await db.exec(ROLE_SQL.replace(":'relayer_password'", "'test-only-password'"));
  userId = (await seedUser(db)).user.id;
}, TEST_DB_TIMEOUT_MS);
afterAll(async () => {
  await db.close();
});

/** Runs fn as pera_relayer; the role ends with the transaction. */
const asRelayer = <T>(fn: (tx: Tx) => Promise<T>): Promise<T> =>
  db.transaction(async (tx) => {
    await tx.exec("set local role pera_relayer");
    return fn(tx);
  });

async function burnedTransfer(): Promise<string> {
  const op = await seedOperation(db, { userId, tool: "bridge" });
  await createApprovedOnlyTransfer(db, { userId, operationId: op.id, amount: 10_000_000n, approveTx: "a".repeat(64) });
  await markTransferBurned(db, { userId, operationId: op.id, burnTx: "b".repeat(64), mintRecipient: `0x${"0".repeat(24)}${"cd".repeat(20)}`, destDomain: 6 });
  return op.id;
}

describe("relayer role (sql/relayer-role.sql)", () => {
  it("can run every relayer query", async () => {
    const minted = await burnedTransfer();
    const failed = await burnedTransfer();
    const burned = await asRelayer((tx) => listBurnedTransfers(tx));
    expect(burned.map((t) => t.operationId)).toEqual(expect.arrayContaining([minted, failed]));
    expect(await asRelayer((tx) => recordTransferAttempt(tx, { userId, operationId: minted, error: null, nonce: "0x01", message: "0xmsg", attestation: "0xatt" }))).toMatchObject({
      attempts: 1,
    });
    // Progress that is not a failed try (a mint in flight) keeps the count.
    expect(await asRelayer((tx) => recordTransferAttempt(tx, { userId, operationId: minted, error: "mint in flight", countAttempt: false }))).toMatchObject({
      attempts: 1,
      lastError: "mint in flight",
    });
    // Each receiveMessage it broadcasts, before the receipt wait.
    expect(await asRelayer((tx) => recordMintSent(tx, { userId, operationId: minted, txHash: `0x${"e".repeat(64)}` }))).toMatchObject({
      mintTxsSent: [`0x${"e".repeat(64)}`],
    });
    expect(await asRelayer((tx) => markTransferMinted(tx, { userId, operationId: minted, mintTx: `0x${"e".repeat(64)}` }))).toMatchObject({ status: "minted" });
    expect(await asRelayer((tx) => markTransferFailed(tx, { userId, operationId: failed, error: "nonce already used" }))).toMatchObject({ status: "failed" });
  });

  it.each(["users", "wallets", "policies", "grants", "agent_tokens", "operations", "approvals", "chain_txs", "spend_ledger", "events", "settings", "bridge_destinations", "schema_migrations"])(
    "cannot read %s",
    async (table) => {
      expect(sqlState(await rejection(asRelayer((tx) => tx.query(`select 1 from ${table} limit 1`))))).toBe("42501");
    },
  );

  it.each(["amount", "mint_recipient", "dest_domain", "burn_tx", "approve_tx", "user_id", "operation_id", "notified_at", "created_at"])(
    "cannot change %s",
    async (column) => {
      expect(sqlState(await rejection(asRelayer((tx) => tx.query(`update bridge_transfers set ${column} = ${column}`))))).toBe("42501");
    },
  );

  it("cannot insert or delete transfers, or run the API's writes", async () => {
    const id = await burnedTransfer();
    expect(sqlState(await rejection(asRelayer((tx) => createApprovedOnlyTransfer(tx, { userId, operationId: id, amount: 1n, approveTx: "f".repeat(64) }))))).toBe("42501");
    expect(sqlState(await rejection(asRelayer((tx) => tx.query("delete from bridge_transfers where operation_id = $1", [id]))))).toBe("42501");
    await markTransferFailed(db, { userId, operationId: id, error: "x" });
    expect(sqlState(await rejection(asRelayer((tx) => markTransferNotified(tx, { userId, operationId: id }))))).toBe("42501");
    expect((await getBridgeTransfer(db, userId, id))?.notifiedAt).toBeNull();
  });
});
