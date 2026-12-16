import { randomBytes } from "node:crypto";
import { PeraError } from "@pera/core";
import { stellarTxUrl } from "@pera/core/explorer";
import {
  createApprovedOnlyTransfer,
  getBridgeTransfer,
  getOperation,
  listChainTxs,
  markTransferBurned,
  markTransferFailed,
  markTransferMinted,
  updateOperation,
  type OperationStatus,
} from "@pera/db";
import { seedOperation, TEST_DB_TIMEOUT_MS } from "@pera/db/testing";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { EventType } from "../services/types";
import { buildTestContext, fakeServices, recordingEvents, type RecordingEvents, type TestContext } from "../testing";
import type { ToolResult } from "../tools/types";
import { notifyBridgeTransfers } from "./bridge";

const EVM = `0x${"ab".repeat(20)}`;
const EVM_BYTES32 = `0x${"0".repeat(24)}${"ab".repeat(20)}`;
const hex32 = (): string => randomBytes(32).toString("hex");

let tc: TestContext;
let events: RecordingEvents;

beforeAll(async () => {
  tc = await buildTestContext();
}, TEST_DB_TIMEOUT_MS);
afterAll(async () => tc?.close());
beforeEach(() => {
  events = recordingEvents({ clock: tc.clock });
});

const services = () => fakeServices({ events });

interface Seeded {
  userId: string;
  operationId: string;
  approveTx: string;
  burnTx: string;
  stored: ToolResult;
}

/**
 * A burned bridge the way the pipeline leaves it: operation (auto: submitted, ask: succeeded) with
 * finish()'s ToolResult, and a bridge_transfers row the tool opened and burned.
 */
async function seedBurned(opts: { mode?: "auto" | "ask"; status?: OperationStatus; result?: unknown } = {}): Promise<Seeded> {
  const mode = opts.mode ?? "auto";
  const owner = await tc.createOwner({ fund: false });
  const status = opts.status ?? (mode === "auto" ? "submitted" : "succeeded");
  const op = await seedOperation(tc.db, { userId: owner.userId, tool: "bridge", request: { amount: "0.5" }, status, mode });
  const approveTx = hex32();
  const burnTx = hex32();
  const stored: ToolResult = {
    status: "submitted",
    operation_id: op.id,
    tool: "bridge",
    mode,
    tx_hashes: [approveTx, burnTx],
    explorer: [stellarTxUrl(approveTx), stellarTxUrl(burnTx)],
    result: { burn_tx: burnTx, amount: "0.5", evm_address: EVM, mint: "pending", iris: `https://iris-api-sandbox.circle.com/v2/messages/27?transactionHash=${burnTx}` },
    ...(mode === "ask" ? { approval_id: "appr-1" } : {}),
  };
  await updateOperation(tc.db, { id: op.id, userId: owner.userId, patch: { result: opts.result === undefined ? stored : opts.result } });
  await createApprovedOnlyTransfer(tc.db, { userId: owner.userId, operationId: op.id, amount: "5000000", approveTx });
  await markTransferBurned(tc.db, { userId: owner.userId, operationId: op.id, burnTx, mintRecipient: EVM_BYTES32, destDomain: 6 });
  return { userId: owner.userId, operationId: op.id, approveTx, burnTx, stored };
}

async function mint(s: Seeded): Promise<string> {
  const mintTx = `0x${hex32()}`;
  await markTransferMinted(tc.db, { userId: s.userId, operationId: s.operationId, mintTx, nonce: `0x${hex32()}` });
  return mintTx;
}

const operation = (s: Seeded) => getOperation(tc.db, s.userId, s.operationId);
const row = (s: Seeded) => getBridgeTransfer(tc.db, s.userId, s.operationId);

describe("notifyBridgeTransfers", () => {
  it("auto bridge: records the mint, moves the operation to succeeded, emits bridge.minted once", async () => {
    const s = await seedBurned();
    const mintTx = await mint(s);

    expect(await notifyBridgeTransfers(tc.ctx, services())).toBe(1);

    const op = await operation(s);
    expect(op?.status).toBe("succeeded");
    expect(op?.result).toEqual({
      ...s.stored,
      status: "succeeded",
      tx_hashes: [s.approveTx, s.burnTx, mintTx],
      explorer: [stellarTxUrl(s.approveTx), stellarTxUrl(s.burnTx), `https://sepolia.basescan.org/tx/${mintTx}`],
      result: { ...(s.stored as { result: object }).result, mint: "minted", mint_tx: mintTx, mint_explorer: `https://sepolia.basescan.org/tx/${mintTx}` },
    });
    expect(await listChainTxs(tc.db, s.userId, s.operationId)).toEqual([
      expect.objectContaining({ network: "eip155:84532", hash: mintTx, kind: "mint", status: "succeeded" }),
    ]);
    expect(events.events).toEqual([
      expect.objectContaining({ userId: s.userId, type: "bridge.minted", payload: { operationId: s.operationId, status: "minted", mintTx, evmAddress: EVM, amount: "0.5" } }),
    ]);
    expect((await row(s))?.notifiedAt).toBe(new Date(tc.clock.now()).toISOString());

    expect(await notifyBridgeTransfers(tc.ctx, services())).toBe(0);
    expect(events.events).toHaveLength(1);
  });

  it("ask bridge already succeeded: only merges the mint into the result", async () => {
    const s = await seedBurned({ mode: "ask" });
    const mintTx = await mint(s);
    expect(await notifyBridgeTransfers(tc.ctx, services())).toBe(1);
    const op = await operation(s);
    expect(op?.status).toBe("succeeded");
    expect(op?.result).toMatchObject({ status: "succeeded", approval_id: "appr-1", tx_hashes: [s.approveTx, s.burnTx, mintTx], result: { mint: "minted", mint_tx: mintTx } });
    expect(events.ofType("bridge.minted", s.userId)).toHaveLength(1);
  });

  it("failed transfer: keeps the operation, merges the failure and announces it", async () => {
    const s = await seedBurned();
    await markTransferFailed(tc.db, { userId: s.userId, operationId: s.operationId, error: "gave up after 60 attempts: Iris: pending_confirmations" });

    expect(await notifyBridgeTransfers(tc.ctx, services())).toBe(1);

    const op = await operation(s);
    expect(op?.status).toBe("submitted");
    expect(op?.result).toEqual({
      ...s.stored,
      result: { ...(s.stored as { result: object }).result, mint: "failed", mint_error: "gave up after 60 attempts: Iris: pending_confirmations" },
    });
    expect(await listChainTxs(tc.db, s.userId, s.operationId)).toEqual([]);
    expect(events.events).toEqual([
      expect.objectContaining({
        userId: s.userId,
        type: "bridge.minted",
        payload: { operationId: s.operationId, status: "failed", mintTx: null, evmAddress: EVM, amount: "0.5", error: "gave up after 60 attempts: Iris: pending_confirmations" },
      }),
    ]);
    expect((await row(s))?.notifiedAt).not.toBeNull();
  });

  it("failed, requeued, then minted: the result says minted and drops the earlier mint_error", async () => {
    const s = await seedBurned();
    await markTransferFailed(tc.db, { userId: s.userId, operationId: s.operationId, error: "gave up after 60 attempts: Iris: pending_confirmations" });
    expect(await notifyBridgeTransfers(tc.ctx, services())).toBe(1);
    expect((await operation(s))?.result).toMatchObject({ result: { mint: "failed", mint_error: "gave up after 60 attempts: Iris: pending_confirmations" } });

    // What bridge-resume --requeue writes (scripts/lib/bridge/requeue.ts): burned again, to be announced again.
    await tc.db.query(
      "update bridge_transfers set status = 'burned', attempts = 0, notified_at = null, last_error = $2, updated_at = $3 where operation_id = $1 and status = 'failed'",
      [s.operationId, "requeued by bridge-resume; it had failed with: gave up after 60 attempts", new Date(tc.clock.now()).toISOString()],
    );
    const mintTx = await mint(s);
    expect(await notifyBridgeTransfers(tc.ctx, services())).toBe(1);

    const op = await operation(s);
    expect(op?.status).toBe("succeeded");
    expect(op?.result).toEqual({
      ...s.stored,
      status: "succeeded",
      tx_hashes: [s.approveTx, s.burnTx, mintTx],
      explorer: [stellarTxUrl(s.approveTx), stellarTxUrl(s.burnTx), `https://sepolia.basescan.org/tx/${mintTx}`],
      result: { ...(s.stored as { result: object }).result, mint: "minted", mint_tx: mintTx, mint_explorer: `https://sepolia.basescan.org/tx/${mintTx}` },
    });
    expect(events.ofType("bridge.minted", s.userId).map((e) => e.payload["status"])).toEqual(["failed", "minted"]);
  });

  it("retries a row whose event could not be sent, without counting the mint twice", async () => {
    const s = await seedBurned();
    const mintTx = await mint(s);
    let down = true;
    const flaky = fakeServices({
      events: {
        emit: async (userId: string, type: EventType, payload) => {
          if (down) throw new PeraError("events_down", "events table unavailable");
          await events.emit(userId, type, payload);
        },
      },
    });

    expect(await notifyBridgeTransfers(tc.ctx, flaky)).toBe(0);
    expect((await row(s))?.notifiedAt).toBeNull();
    expect((await operation(s))?.status).toBe("succeeded");

    down = false;
    expect(await notifyBridgeTransfers(tc.ctx, flaky)).toBe(1);
    expect((await operation(s))?.result).toMatchObject({ tx_hashes: [s.approveTx, s.burnTx, mintTx] });
    expect(await listChainTxs(tc.db, s.userId, s.operationId)).toHaveLength(1);
    expect(events.ofType("bridge.minted")).toHaveLength(1);
    expect((await row(s))?.notifiedAt).not.toBeNull();
  });

  it("announces each transfer to its own owner and keeps going past a row that fails", async () => {
    const a = await seedBurned();
    const b = await seedBurned();
    await mint(a);
    await mint(b);
    const picky = fakeServices({
      events: {
        emit: async (userId: string, type: EventType, payload) => {
          if (userId === a.userId) throw new PeraError("events_down", "not for a");
          await events.emit(userId, type, payload);
        },
      },
    });
    expect(await notifyBridgeTransfers(tc.ctx, picky)).toBe(1);
    expect(events.forUser(b.userId)).toHaveLength(1);
    expect(events.forUser(a.userId)).toHaveLength(0);
    expect((await row(a))?.notifiedAt).toBeNull();
    expect((await row(b))?.notifiedAt).not.toBeNull();

    expect(await notifyBridgeTransfers(tc.ctx, services())).toBe(1);
    expect(events.forUser(a.userId)).toHaveLength(1);
  });

  it("announces without touching an operation that has no submitted or succeeded result", async () => {
    const s = await seedBurned({ status: "failed", result: { status: "failed", operation_id: "x", tool: "bridge", error: { code: "e", message: "m" }, tx_hashes: [] } });
    const mintTx = await mint(s);
    expect(await notifyBridgeTransfers(tc.ctx, services())).toBe(1);
    const op = await operation(s);
    expect(op?.status).toBe("failed");
    expect(op?.result).toMatchObject({ status: "failed" });
    expect(await listChainTxs(tc.db, s.userId, s.operationId)).toEqual([expect.objectContaining({ hash: mintTx, kind: "mint" })]);
    expect(events.ofType("bridge.minted", s.userId)).toHaveLength(1);
  });

  it("ignores transfers still in flight", async () => {
    const s = await seedBurned();
    expect(await notifyBridgeTransfers(tc.ctx, services())).toBe(0);
    expect((await operation(s))?.status).toBe("submitted");
    expect(events.events).toEqual([]);
  });
});
