import { randomBytes } from "node:crypto";
import { PeraError } from "@pera/core";
import { evmAddressToBytes32Hex, type BaseMinter, type IrisMessage, type MintResult } from "@pera/cctp";
import { createApprovedOnlyTransfer, getBridgeTransfer, markTransferBurned, type Db, type DbOrTx } from "@pera/db";
import { openTestDb, seedOperation, seedUser, TEST_DB_TIMEOUT_MS } from "@pera/db/testing";
import type { Hex } from "viem";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { plainBurn } from "@pera/cctp/fixtures";
import { createRelayer, retryDelayMs, type RelayerLog, type RelayerOptions } from "./relayer";

// The recorded testnet burn af92872d…: 0.3 USDC to 0x18762f…, max_fee 0, standard finality.
const recorded = plainBurn().response.messages[0]!;
const MESSAGE = recorded.message as Hex;
const ATTESTATION = recorded.attestation as Hex;
const NONCE = recorded.eventNonce as Hex;
const IRIS_MINT_TX = recorded.destinationMintTxHash as Hex;
const RECIPIENT = "0x18762f1cb5871147ab83598956f695fa5dc4d03d";
const AMOUNT = "3000000";
const GAS_ACCOUNT = "0x1111111111111111111111111111111111111111";
const OUR_MINT: Hex = `0x${"ab".repeat(32)}`;
const T0 = Date.parse("2026-12-14T12:00:00Z");

const hex32 = (): string => randomBytes(32).toString("hex");

let db: Db;
let clock = T0;
const now = () => clock;

beforeAll(async () => {
  db = await openTestDb();
}, TEST_DB_TIMEOUT_MS);
afterAll(async () => db?.close());
beforeEach(async () => {
  // The relayer reads every user's burned rows: each test starts from an empty table.
  await db.exec("delete from bridge_transfers");
  clock += 60 * 60_000;
});

/** A burned transfer the way the API leaves it (approve, then burn with the decoded recipient). */
async function seedBurned(opts: { recipient?: string; destDomain?: number; amount?: string } = {}) {
  const at = new Date(clock);
  const { user } = await seedUser(db, { now: at });
  const op = await seedOperation(db, { userId: user.id, tool: "bridge", request: { amount: "0.3" }, status: "submitted", now: at });
  const burnTx = hex32();
  await createApprovedOnlyTransfer(db, { userId: user.id, operationId: op.id, amount: opts.amount ?? AMOUNT, approveTx: hex32(), now: at });
  await markTransferBurned(db, {
    userId: user.id,
    operationId: op.id,
    burnTx,
    mintRecipient: evmAddressToBytes32Hex(opts.recipient ?? RECIPIENT),
    destDomain: opts.destDomain ?? 6,
    now: at,
  });
  return { userId: user.id, operationId: op.id, burnTx };
}
type Seeded = Awaited<ReturnType<typeof seedBurned>>;
const row = (s: Seeded) => getBridgeTransfer(db, s.userId, s.operationId);

const complete = (over: Partial<IrisMessage> = {}): IrisMessage => ({
  status: "complete",
  message: MESSAGE,
  attestation: ATTESTATION,
  eventNonce: NONCE,
  cctpVersion: 2,
  delayReason: null,
  destinationMintTxHash: null,
  ...over,
});
const pendingConfirmations = (): IrisMessage => ({ status: "pending_confirmations", message: null, attestation: null, eventNonce: null, cctpVersion: 2, delayReason: null, destinationMintTxHash: null });

/** Iris by burn hash: messages, an error, or a promise the test resolves later. */
function fakeIris() {
  const calls: string[] = [];
  const replies = new Map<string, IrisMessage[] | Error | Promise<IrisMessage[]>>();
  return {
    calls,
    replies,
    async messages(sourceDomain: number, txHash: string): Promise<IrisMessage[]> {
      expect(sourceDomain).toBe(27);
      calls.push(txHash);
      const r = replies.get(txHash) ?? [];
      if (r instanceof Error) throw r;
      return r;
    },
  };
}

/** MessageTransmitterV2 as the relayer sees it: usedNonces, receiveMessage, the gas balance. */
function fakeMinter(state: { used?: boolean; result?: MintResult | Error; gas?: bigint | Error } = {}) {
  const calls = { isNonceUsed: [] as string[], receiveMessage: [] as [string, string][], gasBalance: 0 };
  const minter: Pick<BaseMinter, "address" | "isNonceUsed" | "receiveMessage" | "gasBalance"> = {
    address: GAS_ACCOUNT,
    async isNonceUsed(nonce) {
      calls.isNonceUsed.push(nonce);
      return state.used ?? false;
    },
    async receiveMessage(message, attestation) {
      calls.receiveMessage.push([message, attestation]);
      const r = state.result ?? { txHash: OUR_MINT, status: "success" };
      if (r instanceof Error) throw r;
      if (r.status === "success") state.used = true;
      return r;
    },
    async gasBalance() {
      calls.gasBalance++;
      const g = state.gas ?? 10n ** 18n;
      if (g instanceof Error) throw g;
      return g;
    },
  };
  return { minter, calls, state };
}

function recordingLog() {
  const lines: { level: string; obj: Record<string, unknown>; msg: string }[] = [];
  const at = (level: string) => (obj: object, msg: string) => void lines.push({ level, obj: obj as Record<string, unknown>, msg });
  const log: RelayerLog = { debug: at("debug"), info: at("info"), warn: at("warn"), error: at("error") };
  return { lines, log, messages: (level: string) => lines.filter((l) => l.level === level).map((l) => l.msg) };
}

function setup(opts: Partial<RelayerOptions> & { minterState?: Parameters<typeof fakeMinter>[0] } = {}) {
  const iris = fakeIris();
  const m = fakeMinter(opts.minterState);
  const logs = recordingLog();
  const { minterState: _, ...rest } = opts;
  const relayer = createRelayer({ db, iris, minter: m.minter, log: logs.log, now, ...rest });
  return { relayer, iris, minter: m, logs };
}

const report = (over: Partial<Record<"burned" | "tried" | "minted" | "failed" | "pending" | "errors", number>>) => ({
  burned: 0,
  tried: 0,
  minted: 0,
  failed: 0,
  pending: 0,
  errors: 0,
  ...over,
});

async function waitFor(condition: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("waitFor: timed out");
    await new Promise((r) => setTimeout(r, 5));
  }
}

describe("retryDelayMs", () => {
  it("polls every interval for the first attempts, then doubles up to the cap", () => {
    expect([0, 1, 12, 13, 14, 18, 19, 1_000].map((n) => retryDelayMs(n))).toEqual([0, 5_000, 5_000, 10_000, 20_000, 320_000, 600_000, 600_000]);
    expect(retryDelayMs(3, { pollMs: 1_000, fastAttempts: 1, maxBackoffMs: 3_000 })).toBe(3_000);
  });
});

describe("tick", () => {
  it("mints an attested burn and stores what Iris attested", async () => {
    const s = await seedBurned();
    const { relayer, iris, minter, logs } = setup();
    iris.replies.set(s.burnTx, [complete()]);

    expect(await relayer.tick()).toEqual(report({ burned: 1, tried: 1, minted: 1 }));
    expect(await row(s)).toMatchObject({ status: "minted", mintTx: OUR_MINT, nonce: NONCE, message: MESSAGE, attestation: ATTESTATION, attempts: 0, lastError: null });
    expect(iris.calls).toEqual([s.burnTx]);
    expect(minter.calls.isNonceUsed).toEqual([NONCE]);
    expect(minter.calls.receiveMessage).toEqual([[MESSAGE, ATTESTATION]]);
    expect(logs.lines).toContainEqual({ level: "info", obj: { operationId: s.operationId, mintTx: OUR_MINT, alreadyUsed: false }, msg: "bridge transfer minted on Base Sepolia" });

    expect(await relayer.tick()).toEqual(report({}));
  });

  it("waits for Iris on the poll interval, then mints", async () => {
    const s = await seedBurned();
    const { relayer, iris } = setup();

    expect(await relayer.tick()).toEqual(report({ burned: 1, tried: 1, pending: 1 }));
    expect(await row(s)).toMatchObject({ status: "burned", attempts: 1, lastError: "Iris has not seen the burn yet" });
    // Not due again before the interval passed.
    expect(await relayer.tick()).toEqual(report({ burned: 1 }));

    clock += 5_000;
    iris.replies.set(s.burnTx, [pendingConfirmations()]);
    expect(await relayer.tick()).toEqual(report({ burned: 1, tried: 1, pending: 1 }));
    expect(await row(s)).toMatchObject({ attempts: 2, lastError: "Iris: pending_confirmations" });

    clock += 5_000;
    iris.replies.set(s.burnTx, [complete()]);
    expect(await relayer.tick()).toEqual(report({ burned: 1, tried: 1, minted: 1 }));
    expect(await row(s)).toMatchObject({ status: "minted", mintTx: OUR_MINT, lastError: null });
  });

  it("gives up after maxAttempts and says the burn can still be relayed", async () => {
    const s = await seedBurned();
    const { relayer, logs } = setup({ maxAttempts: 3 });
    for (let i = 0; i < 3; i++) {
      await relayer.tick();
      clock += 5_000;
    }
    const r = await row(s);
    expect(r?.status).toBe("failed");
    expect(r?.attempts).toBe(3);
    expect(r?.lastError).toBe(
      "gave up after 3 attempts: Iris has not seen the burn yet. The burn is final on Stellar; its attested message can still be received on Base Sepolia by anyone.",
    );
    expect(logs.messages("warn")).toContain("bridge transfer failed");
    expect(await relayer.tick()).toEqual(report({}));
  });

  it("never mints a message that is not the recorded burn", async () => {
    const otherRecipient = await seedBurned({ recipient: `0x${"cd".repeat(20)}` });
    const otherAmount = await seedBurned({ amount: "2000000" });
    const otherDomain = await seedBurned();
    const twoMessages = await seedBurned();
    const { relayer, iris, minter } = setup();
    iris.replies.set(otherRecipient.burnTx, [complete()]);
    iris.replies.set(otherAmount.burnTx, [complete()]);
    // Header bytes 8-12 hold the destination domain.
    iris.replies.set(otherDomain.burnTx, [complete({ message: `${MESSAGE.slice(0, 18)}00000003${MESSAGE.slice(26)}` as Hex })]);
    iris.replies.set(twoMessages.burnTx, [complete(), complete()]);

    expect(await relayer.tick()).toEqual(report({ burned: 4, tried: 4, failed: 4 }));
    expect(minter.calls.isNonceUsed).toEqual([]);
    expect(minter.calls.receiveMessage).toEqual([]);

    const a = await row(otherRecipient);
    expect(a).toMatchObject({ status: "failed", nonce: NONCE, message: MESSAGE, attestation: ATTESTATION });
    expect(a?.lastError).toMatch(/^the attested message does not match the recorded burn, so it was not minted: body\.mintRecipient: expected 0x0+cdcd/);
    expect((await row(otherAmount))?.lastError).toContain("body.amount: expected 2000000, got 3000000");
    expect((await row(otherDomain))?.lastError).toContain("destinationDomain: expected 6, got 3");
    expect(await row(twoMessages)).toMatchObject({ status: "failed", nonce: null, message: null, lastError: expect.stringContaining("messages: expected 1, got 2") });
  });

  it("takes a used nonce as minted, with the mint hash Iris reports", async () => {
    const s = await seedBurned();
    const { relayer, iris, minter } = setup({ minterState: { used: true } });
    iris.replies.set(s.burnTx, [complete({ destinationMintTxHash: IRIS_MINT_TX })]);
    expect(await relayer.tick()).toEqual(report({ burned: 1, tried: 1, minted: 1 }));
    expect(await row(s)).toMatchObject({ status: "minted", mintTx: IRIS_MINT_TX, nonce: NONCE });
    expect(minter.calls.receiveMessage).toEqual([]);
  });

  it("keeps waiting, never giving up, while the nonce is used but no mint hash is known", async () => {
    const s = await seedBurned();
    const { relayer, iris } = setup({ maxAttempts: 2, minterState: { used: true } });
    iris.replies.set(s.burnTx, [complete()]);
    for (let i = 0; i < 4; i++) {
      expect(await relayer.tick()).toEqual(report({ burned: 1, tried: 1, pending: 1 }));
      clock += 5_000;
    }
    expect(await row(s)).toMatchObject({ status: "burned", attempts: 4, lastError: "minted on Base Sepolia; waiting for Iris to report the mint transaction" });
    iris.replies.set(s.burnTx, [complete({ destinationMintTxHash: IRIS_MINT_TX })]);
    expect(await relayer.tick()).toEqual(report({ burned: 1, tried: 1, minted: 1 }));
    expect((await row(s))?.mintTx).toBe(IRIS_MINT_TX);
  });

  it("records a mint sent without a receipt once its nonce shows as used", async () => {
    const s = await seedBurned();
    const { relayer, iris, minter } = setup({ minterState: { result: { txHash: OUR_MINT, status: "pending" } } });
    iris.replies.set(s.burnTx, [complete()]);

    expect(await relayer.tick()).toEqual(report({ burned: 1, tried: 1, pending: 1 }));
    expect(await row(s)).toMatchObject({ status: "burned", attempts: 1, nonce: NONCE, lastError: `mint ${OUR_MINT} sent; no receipt yet` });

    minter.state.used = true;
    clock += 5_000;
    expect(await relayer.tick()).toEqual(report({ burned: 1, tried: 1, minted: 1 }));
    expect(await row(s)).toMatchObject({ status: "minted", mintTx: OUR_MINT });
    expect(minter.calls.receiveMessage).toHaveLength(1);
  });

  it("resumes after a restart from the row alone", async () => {
    const sent = await seedBurned();
    const waiting = await seedBurned();
    const first = setup({ minterState: { result: { txHash: OUR_MINT, status: "pending" } } });
    first.iris.replies.set(sent.burnTx, [complete()]);
    await first.relayer.tick();
    await first.relayer.stop();
    expect(await row(waiting)).toMatchObject({ attempts: 1 });

    // A new process: nothing in memory, the mint went through meanwhile.
    const second = setup({ minterState: { used: true } });
    second.iris.replies.set(sent.burnTx, [complete({ destinationMintTxHash: IRIS_MINT_TX })]);
    // The backoff comes from the rows: nothing is due right after the restart.
    expect(await second.relayer.tick()).toEqual(report({ burned: 2 }));
    clock += 5_000;
    expect(await second.relayer.tick()).toEqual(report({ burned: 2, tried: 2, minted: 1, pending: 1 }));
    expect(await row(sent)).toMatchObject({ status: "minted", mintTx: IRIS_MINT_TX });
    expect(second.minter.calls.receiveMessage).toEqual([]);
    expect(await row(waiting)).toMatchObject({ status: "burned", attempts: 2 });
  });

  it("retries reverted mints and errors from Iris or Base Sepolia, then gives up", async () => {
    const s = await seedBurned();
    const { relayer, iris, minter } = setup({ maxAttempts: 3, minterState: { result: { txHash: OUR_MINT, status: "reverted" } } });
    iris.replies.set(s.burnTx, [complete()]);
    await relayer.tick();
    expect(await row(s)).toMatchObject({ status: "burned", attempts: 1, lastError: `mint ${OUR_MINT} reverted`, attestation: ATTESTATION });

    clock += 5_000;
    iris.replies.set(s.burnTx, new PeraError("iris_unavailable", "Iris did not answer"));
    await relayer.tick();
    expect(await row(s)).toMatchObject({ attempts: 2, lastError: "iris_unavailable: Iris did not answer" });

    clock += 5_000;
    iris.replies.set(s.burnTx, [complete()]);
    minter.state.result = new PeraError("mint_send_failed", "receiveMessage could not be sent: insufficient funds for gas");
    expect(await relayer.tick()).toEqual(report({ burned: 1, tried: 1, failed: 1 }));
    expect((await row(s))?.lastError).toMatch(/^gave up after 3 attempts: mint_send_failed: receiveMessage could not be sent: insufficient funds for gas\./);
  });

  it("fails a row that is not a burn to Base Sepolia without asking Iris", async () => {
    const s = await seedBurned({ destDomain: 3 });
    const { relayer, iris } = setup();
    expect(await relayer.tick()).toEqual(report({ burned: 1, tried: 1, failed: 1 }));
    expect((await row(s))?.lastError).toBe("not a burn to Base Sepolia (dest_domain 3): the relayer mints only on domain 6");
    expect(iris.calls).toEqual([]);
  });

  it("warns when the gas account runs low, reading the balance at most every gasCheckMs", async () => {
    const { relayer, minter, logs } = setup({ minterState: { gas: 10n ** 15n } });
    await relayer.tick();
    expect(logs.lines.filter((l) => l.level === "warn")).toEqual([
      {
        level: "warn",
        obj: { gasAccount: GAS_ACCOUNT, balanceWei: "1000000000000000", warnBelowWei: "2000000000000000" },
        msg: "relayer gas balance is low: top up the Base Sepolia gas account",
      },
    ]);
    clock += 60_000;
    await relayer.tick();
    expect(minter.calls.gasBalance).toBe(1);

    clock += 10 * 60_000;
    minter.state.gas = new PeraError("base_rpc_error", "Base Sepolia balance read failed: timeout");
    await relayer.tick();
    expect(minter.calls.gasBalance).toBe(2);
    expect(logs.lines.at(-1)).toMatchObject({ level: "warn", msg: "could not read the relayer gas balance", obj: { err: "base_rpc_error: Base Sepolia balance read failed: timeout" } });

    clock += 10 * 60_000;
    minter.state.gas = 10n ** 18n;
    const warnings = logs.messages("warn").length;
    await relayer.tick();
    expect(logs.messages("warn")).toHaveLength(warnings);
  });

  it("counts a row whose outcome cannot be written as an error and goes on with the others", async () => {
    const bad = await seedBurned();
    const good = await seedBurned();
    const flaky: DbOrTx = {
      ...db,
      query: async <T>(sql: string, params: readonly unknown[] = []) => {
        if (sql.trimStart().startsWith("update") && params[0] === bad.operationId) throw new Error("connection reset");
        return db.query<T>(sql, params);
      },
    };
    const { relayer, logs } = setup({ db: flaky });
    expect(await relayer.tick()).toEqual(report({ burned: 2, tried: 2, pending: 1, errors: 1 }));
    expect(await row(good)).toMatchObject({ attempts: 1 });
    expect(await row(bad)).toMatchObject({ attempts: 0 });
    expect(logs.lines).toContainEqual({ level: "error", obj: { operationId: bad.operationId, err: "connection reset" }, msg: "could not write a bridge transfer outcome" });
  });

  it("is not re-entrant: a tick during a tick waits for it", async () => {
    const s = await seedBurned();
    const { relayer, iris } = setup();
    const [a, b] = await Promise.all([relayer.tick(), relayer.tick()]);
    expect(a).toBe(b);
    expect(iris.calls).toEqual([s.burnTx]);
  });
});

describe("start and stop", () => {
  it("ticks on the interval and stops after the row in progress", async () => {
    const s = await seedBurned();
    const { relayer, iris } = setup({ pollMs: 10 });
    let release!: (m: IrisMessage[]) => void;
    iris.replies.set(s.burnTx, new Promise<IrisMessage[]>((r) => (release = r)));

    relayer.start();
    expect(relayer.running).toBe(true);
    await waitFor(() => iris.calls.length === 1);
    let stopped = false;
    const stopping = relayer.stop().then(() => (stopped = true));
    await new Promise((r) => setTimeout(r, 20));
    expect(stopped).toBe(false);
    release([]);
    await stopping;
    expect(relayer.running).toBe(false);
    expect(await row(s)).toMatchObject({ attempts: 1, lastError: "Iris has not seen the burn yet" });
    await new Promise((r) => setTimeout(r, 40));
    expect(iris.calls).toHaveLength(1);
  });

  it("keeps looping when a tick cannot read the database", async () => {
    const down: DbOrTx = {
      ...db,
      query: async () => {
        throw new Error("database is down");
      },
    };
    const { relayer, logs } = setup({ db: down, pollMs: 5 });
    await expect(relayer.tick()).rejects.toThrow("database is down");
    relayer.start();
    await waitFor(() => logs.messages("error").filter((m) => m === "relayer tick failed").length >= 2);
    await relayer.stop();
    expect(logs.lines.find((l) => l.msg === "relayer tick failed")?.obj).toEqual({ err: "database is down" });
  });
});
