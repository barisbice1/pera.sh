import { randomBytes } from "node:crypto";
import { PeraError } from "@pera/core";
import { evmAddressToBytes32Hex, type BaseMinter, type IrisMessage, type MintResult, type MintTxStatus } from "@pera/cctp";
import { createApprovedOnlyTransfer, getBridgeTransfer, markTransferBurned, type BridgeTransfer, type Db, type DbOrTx } from "@pera/db";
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
const TX1: Hex = `0x${"a1".repeat(32)}`;
const TX2: Hex = `0x${"b2".repeat(32)}`;
const WAITING_FOR_IRIS = "minted on Base Sepolia; waiting for Iris to report the mint transaction";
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

interface MinterState {
  /** usedNonces; an Error makes the read fail. */
  used?: boolean | Error;
  result?: MintResult | Error;
  /** What transactionStatus reports per hash; a hash receiveMessage returned defaults to its result's status. */
  statuses: Map<string, MintTxStatus | Error>;
  /** Awaited between the broadcast and receiveMessage's return: a receipt wait the test holds open. */
  receiptWait?: Promise<void>;
  /** Runs after a send, before receiveMessage returns (another mint landing meanwhile). */
  onSend?: () => void;
  /** Runs during a status read, before it answers (a mint landing meanwhile). */
  onStatusRead?: () => void;
  gas?: bigint | Error;
}

/** MessageTransmitterV2 as the relayer sees it: usedNonces, receiveMessage, transaction status, the gas balance. */
function fakeMinter(init: Partial<MinterState> = {}) {
  const state: MinterState = { statuses: new Map(), ...init };
  const calls = { isNonceUsed: [] as string[], receiveMessage: [] as [string, string][], transactionStatus: [] as string[], gasBalance: 0 };
  const sentAs = new Map<string, MintTxStatus>();
  const minter: Pick<BaseMinter, "address" | "isNonceUsed" | "receiveMessage" | "transactionStatus" | "gasBalance"> = {
    address: GAS_ACCOUNT,
    async isNonceUsed(nonce) {
      calls.isNonceUsed.push(nonce);
      if (state.used instanceof Error) throw state.used;
      return state.used ?? false;
    },
    async receiveMessage(message, attestation, onBroadcast) {
      calls.receiveMessage.push([message, attestation]);
      const r = state.result ?? { txHash: OUR_MINT, status: "success" };
      if (r instanceof Error) throw r;
      sentAs.set(r.txHash, r.status);
      // Like createBaseMinter: the hash is handed over once the transaction is out, before the receipt wait.
      await onBroadcast?.(r.txHash);
      await state.receiptWait;
      if (r.status === "success") state.used = true;
      state.onSend?.();
      return r;
    },
    async transactionStatus(txHash) {
      calls.transactionStatus.push(txHash);
      const s = state.statuses.get(txHash) ?? sentAs.get(txHash) ?? "unknown";
      state.onStatusRead?.();
      if (s instanceof Error) throw s;
      return s;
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

function setup(opts: Partial<RelayerOptions> & { minterState?: Partial<MinterState> } = {}) {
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

/** Polls the row until it matches, for a tick that runs on in the background. */
async function waitForRow(s: Seeded, condition: (r: BridgeTransfer) => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const r = await row(s);
    if (r !== null && condition(r)) return;
    if (Date.now() > deadline) throw new Error("waitForRow: timed out");
    await new Promise((resolve) => setTimeout(resolve, 5));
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
    const { relayer, iris, minter } = setup({ maxAttempts: 2, minterState: { used: true } });
    iris.replies.set(s.burnTx, [complete()]);
    for (let i = 0; i < 4; i++) {
      expect(await relayer.tick()).toEqual(report({ burned: 1, tried: 1, pending: 1 }));
      clock += 5_000;
    }
    // These checks are not attempts, so the limit stays out of reach.
    expect(await row(s)).toMatchObject({ status: "burned", attempts: 0, lastError: WAITING_FOR_IRIS });

    // The row holds the message: usedNonces is read before Iris, so an Iris outage changes nothing.
    iris.replies.set(s.burnTx, new PeraError("iris_unavailable", "Iris request failed: HTTP 503"));
    expect(await relayer.tick()).toEqual(report({ burned: 1, tried: 1, pending: 1 }));
    expect(await row(s)).toMatchObject({ status: "burned", attempts: 0, lastError: WAITING_FOR_IRIS });

    clock += 5_000;
    iris.replies.set(s.burnTx, [complete({ destinationMintTxHash: IRIS_MINT_TX })]);
    expect(await relayer.tick()).toEqual(report({ burned: 1, tried: 1, minted: 1 }));
    expect((await row(s))?.mintTx).toBe(IRIS_MINT_TX);
    expect(minter.calls.receiveMessage).toEqual([]);
  });

  it("records a mint sent without a receipt once its receipt is a success", async () => {
    const s = await seedBurned();
    const { relayer, iris, minter } = setup({ minterState: { result: { txHash: OUR_MINT, status: "pending" } } });
    iris.replies.set(s.burnTx, [complete()]);

    expect(await relayer.tick()).toEqual(report({ burned: 1, tried: 1, pending: 1 }));
    expect(await row(s)).toMatchObject({ status: "burned", attempts: 0, nonce: NONCE, lastError: `mint ${OUR_MINT} sent; no receipt yet` });

    // The mint lands: the nonce reads as used and its receipt is a success. Iris has no hash yet.
    minter.state.used = true;
    minter.state.statuses.set(OUR_MINT, "success");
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
    expect(await row(sent)).toMatchObject({ attempts: 0, nonce: NONCE, mintTxsSent: [OUR_MINT] });
    expect(await row(waiting)).toMatchObject({ attempts: 1 });

    // A new process: nothing in memory, a mint went through meanwhile (this node does not know OUR_MINT).
    const second = setup({ minterState: { used: true } });
    second.iris.replies.set(sent.burnTx, [complete({ destinationMintTxHash: IRIS_MINT_TX })]);
    // The backoff comes from the rows: the waiting row is not due right after the restart. The row
    // with a mint in flight used no attempt, so it is checked at once: its stored nonce reads as used.
    expect(await second.relayer.tick()).toEqual(report({ burned: 2, tried: 1, minted: 1 }));
    expect(await row(sent)).toMatchObject({ status: "minted", mintTx: IRIS_MINT_TX });
    expect(second.minter.calls.receiveMessage).toEqual([]);
    clock += 5_000;
    expect(await second.relayer.tick()).toEqual(report({ burned: 1, tried: 1, pending: 1 }));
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

describe("never failing a transfer whose mint may have landed", () => {
  /** Polls Iris while it has not attested, leaving `left` attempts of `maxAttempts`. */
  async function useAttempts(relayer: ReturnType<typeof setup>["relayer"], n: number) {
    for (let i = 0; i < n; i++) {
      expect(await relayer.tick()).toMatchObject({ tried: 1, pending: 1 });
      clock += 5_000;
    }
  }

  it("keeps a transfer whose nonce is used when Iris fails at the attempt limit, then mints it with Iris's hash", async () => {
    const s = await seedBurned();
    const { relayer, iris, minter } = setup({ maxAttempts: 3, minterState: { result: { txHash: TX1, status: "pending" } } });
    await useAttempts(relayer, 2);
    iris.replies.set(s.burnTx, [complete()]);
    // TX1 goes out without a receipt: a check on it is not an attempt.
    expect(await relayer.tick()).toEqual(report({ burned: 1, tried: 1, pending: 1 }));
    expect(await row(s)).toMatchObject({ status: "burned", attempts: 2, nonce: NONCE, lastError: `mint ${TX1} sent; no receipt yet` });

    // Someone else's mint lands first (TX1 reverts with "Nonce already used") and Iris starts failing.
    minter.state.used = true;
    minter.state.statuses.set(TX1, "reverted");
    iris.replies.set(s.burnTx, new PeraError("iris_http_error", "Iris returned HTTP 502"));
    for (let i = 0; i < 2; i++) {
      clock += 5_000;
      expect(await relayer.tick()).toEqual(report({ burned: 1, tried: 1, pending: 1 }));
      expect(await row(s)).toMatchObject({ status: "burned", attempts: 2, mintTx: null, lastError: WAITING_FOR_IRIS });
    }

    clock += 5_000;
    iris.replies.set(s.burnTx, [complete({ destinationMintTxHash: IRIS_MINT_TX })]);
    expect(await relayer.tick()).toEqual(report({ burned: 1, tried: 1, minted: 1 }));
    expect(await row(s)).toMatchObject({ status: "minted", mintTx: IRIS_MINT_TX });
    expect(minter.calls.receiveMessage).toHaveLength(1);
  });

  it("does not give up while usedNonces cannot be read at the attempt limit", async () => {
    const s = await seedBurned();
    const { relayer, iris, minter, logs } = setup({ maxAttempts: 3 });
    await useAttempts(relayer, 2);
    iris.replies.set(s.burnTx, [complete()]);
    minter.state.used = new PeraError("base_rpc_error", "Base Sepolia usedNonces read failed: timeout");
    expect(await relayer.tick()).toEqual(report({ burned: 1, tried: 1, pending: 1 }));
    // What Iris attested is kept, and the row waits for the next tick.
    expect(await row(s)).toMatchObject({ status: "burned", attempts: 3, nonce: NONCE, message: MESSAGE, lastError: "base_rpc_error: Base Sepolia usedNonces read failed: timeout" });
    expect(logs.messages("warn")).toContain("bridge transfer out of attempts, but its mint may have landed: not given up");

    clock += 5_000;
    expect(await relayer.tick()).toEqual(report({ burned: 1, tried: 1, pending: 1 }));
    expect(await row(s)).toMatchObject({ status: "burned", attempts: 4 });

    // Base Sepolia answers again: the message was received meanwhile (by hand), and Iris reports the mint.
    minter.state.used = true;
    iris.replies.set(s.burnTx, [complete({ destinationMintTxHash: IRIS_MINT_TX })]);
    clock += 5_000;
    expect(await relayer.tick()).toEqual(report({ burned: 1, tried: 1, minted: 1 }));
    expect(await row(s)).toMatchObject({ status: "minted", mintTx: IRIS_MINT_TX });
    expect(minter.calls.receiveMessage).toEqual([]);
  });

  it("takes a copy that reverts because the nonce was used meanwhile as minted, even at the attempt limit", async () => {
    const s = await seedBurned();
    const { relayer, iris, minter } = setup({ maxAttempts: 3, minterState: { result: { txHash: TX1, status: "reverted" } } });
    await useAttempts(relayer, 2);
    iris.replies.set(s.burnTx, [complete()]);
    // Another mint lands between the usedNonces read and TX1, so TX1 reverts with "Nonce already used".
    minter.state.onSend = () => {
      minter.state.used = true;
    };
    expect(await relayer.tick()).toEqual(report({ burned: 1, tried: 1, pending: 1 }));
    expect(await row(s)).toMatchObject({ status: "burned", attempts: 2, mintTx: null, lastError: WAITING_FOR_IRIS });

    clock += 5_000;
    iris.replies.set(s.burnTx, [complete({ destinationMintTxHash: IRIS_MINT_TX })]);
    expect(await relayer.tick()).toEqual(report({ burned: 1, tried: 1, minted: 1 }));
    expect(await row(s)).toMatchObject({ status: "minted", mintTx: IRIS_MINT_TX });
    expect(minter.calls.receiveMessage).toHaveLength(1);
  });

  it("gives up at the attempt limit once the nonce reads as unused and no sent mint is pending", async () => {
    const s = await seedBurned();
    const { relayer, iris, minter } = setup({ maxAttempts: 3, minterState: { result: { txHash: TX1, status: "pending" } } });
    await useAttempts(relayer, 2);
    iris.replies.set(s.burnTx, [complete()]);
    await relayer.tick();
    // TX1 left the pool without landing, and Iris fails from now on.
    minter.state.statuses.set(TX1, "unknown");
    iris.replies.set(s.burnTx, new PeraError("iris_unavailable", "Iris request failed: HTTP 503"));
    clock += 5_000;
    expect(await relayer.tick()).toEqual(report({ burned: 1, tried: 1, failed: 1 }));
    expect((await row(s))?.lastError).toMatch(/^gave up after 3 attempts: iris_unavailable: Iris request failed: HTTP 503\. The burn is final on Stellar/);
  });

  it("keeps a transfer at the attempt limit while a sent mint is still pending", async () => {
    const s = await seedBurned();
    const { relayer, iris, minter } = setup({ maxAttempts: 3, minterState: { result: { txHash: TX1, status: "pending" } } });
    await useAttempts(relayer, 2);
    iris.replies.set(s.burnTx, [complete()]);
    await relayer.tick();
    // TX1 is still pending, but the status read fails once: unknown, so nothing is sent or given up.
    minter.state.statuses.set(TX1, new PeraError("base_rpc_error", "Base Sepolia receipt read failed: timeout"));
    clock += 5_000;
    expect(await relayer.tick()).toEqual(report({ burned: 1, tried: 1, pending: 1 }));
    expect(await row(s)).toMatchObject({ status: "burned", attempts: 3 });
    minter.state.statuses.set(TX1, "pending");
    clock += 5_000;
    expect(await relayer.tick()).toEqual(report({ burned: 1, tried: 1, pending: 1 }));
    expect(await row(s)).toMatchObject({ status: "burned", attempts: 3, lastError: `mint ${TX1} still pending; no other copy sent` });
    expect(minter.calls.receiveMessage).toHaveLength(1);

    minter.state.used = true;
    minter.state.statuses.set(TX1, "success");
    clock += 5_000;
    expect(await relayer.tick()).toEqual(report({ burned: 1, tried: 1, minted: 1 }));
    expect(await row(s)).toMatchObject({ status: "minted", mintTx: TX1 });
  });

  it.each([
    { meanwhile: "TX1 landed", used: true, tx1: "success", result: { minted: 1 }, row: { status: "minted", mintTx: TX1 } },
    { meanwhile: "TX1 landed, usedNonces lags", used: false, tx1: "success", result: { minted: 1 }, row: { status: "minted", mintTx: TX1 } },
    { meanwhile: "another mint landed, TX1 reverted", used: true, tx1: "reverted", result: { pending: 1 }, row: { status: "burned", mintTx: null, lastError: WAITING_FOR_IRIS } },
    { meanwhile: "nothing landed, TX1 still pending", used: false, tx1: "pending", result: { pending: 1 }, row: { status: "burned", lastError: `mint ${TX1} still pending; no other copy sent` } },
  ] as const)("reads the mint again before giving up when a step fails at the attempt limit: $meanwhile", async ({ used, tx1, result, row: expected }) => {
    const s = await seedBurned();
    const { relayer, iris, minter } = setup({ maxAttempts: 3, minterState: { result: { txHash: TX1, status: "pending" } } });
    await useAttempts(relayer, 2);
    iris.replies.set(s.burnTx, [complete()]);
    await relayer.tick();
    // The step's status read of TX1 fails, which uses the last attempt; the chain moves on during that read.
    minter.state.statuses.set(TX1, new PeraError("base_rpc_error", "Base Sepolia receipt read failed: timeout"));
    minter.state.onStatusRead = () => {
      minter.state.onStatusRead = undefined;
      minter.state.used = used;
      minter.state.statuses.set(TX1, tx1);
    };
    clock += 5_000;
    expect(await relayer.tick()).toEqual(report({ burned: 1, tried: 1, ...result }));
    expect(await row(s)).toMatchObject({ ...expected, attempts: 3 });
    expect(minter.calls.receiveMessage).toHaveLength(1);
  });
});

describe("one mint in flight at a time", () => {
  it("sends no second copy while the first mint is pending, then records it once its receipt is a success", async () => {
    const s = await seedBurned();
    const { relayer, iris, minter } = setup({ minterState: { result: { txHash: TX1, status: "pending" } } });
    iris.replies.set(s.burnTx, [complete()]);
    expect(await relayer.tick()).toEqual(report({ burned: 1, tried: 1, pending: 1 }));

    // TX1 is not mined yet: usedNonces still reads 0 and the simulation would pass again.
    minter.state.result = { txHash: TX2, status: "pending" };
    for (let i = 0; i < 2; i++) {
      clock += 5_000;
      expect(await relayer.tick()).toEqual(report({ burned: 1, tried: 1, pending: 1 }));
    }
    expect(minter.calls.receiveMessage).toHaveLength(1);
    expect(await row(s)).toMatchObject({ status: "burned", attempts: 0, lastError: `mint ${TX1} still pending; no other copy sent` });

    minter.state.used = true;
    minter.state.statuses.set(TX1, "success");
    clock += 5_000;
    expect(await relayer.tick()).toEqual(report({ burned: 1, tried: 1, minted: 1 }));
    expect(await row(s)).toMatchObject({ status: "minted", mintTx: TX1 });
    expect(minter.calls.receiveMessage).toHaveLength(1);
  });

  it("stretches the polling interval with each check on a mint in flight, without counting attempts", async () => {
    const s = await seedBurned();
    const { relayer, iris, minter } = setup({ fastAttempts: 1, minterState: { result: { txHash: TX1, status: "pending" } } });
    iris.replies.set(s.burnTx, [complete()]);
    // Check 1 (sent, no receipt): the next one is due after 5 s.
    expect(await relayer.tick()).toMatchObject({ tried: 1, pending: 1 });
    clock += 5_000;
    // Check 2 (still pending): the next one is due after 10 s.
    expect(await relayer.tick()).toMatchObject({ tried: 1, pending: 1 });
    clock += 5_000;
    expect(await relayer.tick()).toEqual(report({ burned: 1 }));
    clock += 5_000;
    expect(await relayer.tick()).toMatchObject({ tried: 1, pending: 1 });
    expect(await row(s)).toMatchObject({ status: "burned", attempts: 0, lastError: `mint ${TX1} still pending; no other copy sent` });
    expect(minter.calls.receiveMessage).toHaveLength(1);
  });

  it("sends another copy once the first one left the pool without landing", async () => {
    const s = await seedBurned();
    const { relayer, iris, minter } = setup({ minterState: { result: { txHash: TX1, status: "pending" } } });
    iris.replies.set(s.burnTx, [complete()]);
    await relayer.tick();
    minter.state.statuses.set(TX1, "unknown");
    minter.state.result = { txHash: TX2, status: "success" };
    clock += 5_000;
    expect(await relayer.tick()).toEqual(report({ burned: 1, tried: 1, minted: 1 }));
    expect(await row(s)).toMatchObject({ status: "minted", mintTx: TX2 });
    expect(minter.calls.receiveMessage).toHaveLength(2);
  });

  it("never records a copy that reverted as the mint when Iris has no hash yet", async () => {
    const s = await seedBurned();
    const { relayer, iris, minter } = setup({ minterState: { result: { txHash: TX1, status: "pending" } } });
    iris.replies.set(s.burnTx, [complete()]);
    await relayer.tick();

    // Another mint lands first; TX1 then reverts with "Nonce already used". Iris has not indexed the mint.
    minter.state.used = true;
    minter.state.statuses.set(TX1, "reverted");
    clock += 5_000;
    expect(await relayer.tick()).toEqual(report({ burned: 1, tried: 1, pending: 1 }));
    expect(await row(s)).toMatchObject({ status: "burned", mintTx: null, attempts: 0, lastError: WAITING_FOR_IRIS });

    clock += 5_000;
    iris.replies.set(s.burnTx, [complete({ destinationMintTxHash: IRIS_MINT_TX })]);
    expect(await relayer.tick()).toEqual(report({ burned: 1, tried: 1, minted: 1 }));
    expect(await row(s)).toMatchObject({ status: "minted", mintTx: IRIS_MINT_TX });
    expect(minter.calls.receiveMessage).toHaveLength(1);
  });
});

// A new createRelayer over the same database stands for a restarted process: nothing in memory.
describe("after a restart, the sent mints come from the row", () => {
  it("sends no second copy while a mint broadcast before a crash is pending, then records it", async () => {
    const s = await seedBurned();
    // The first process broadcasts TX1 and dies while it waits for the receipt.
    let endWait!: () => void;
    const first = setup({ minterState: { result: { txHash: TX1, status: "pending" }, receiptWait: new Promise<void>((r) => (endWait = r)) } });
    first.iris.replies.set(s.burnTx, [complete()]);
    const crashed = first.relayer.tick();
    await waitForRow(s, (r) => r.mintTxsSent.length > 0);
    expect(await row(s)).toMatchObject({ status: "burned", attempts: 0, mintTxsSent: [TX1], message: null });

    // TX1 is still pending on Base Sepolia; the simulation would pass again.
    const second = setup({ minterState: { result: { txHash: TX2, status: "pending" }, statuses: new Map([[TX1, "pending"]]) } });
    second.iris.replies.set(s.burnTx, [complete()]);
    for (let i = 0; i < 2; i++) {
      expect(await second.relayer.tick()).toEqual(report({ burned: 1, tried: 1, pending: 1 }));
      expect(await row(s)).toMatchObject({ status: "burned", attempts: 0, lastError: `mint ${TX1} still pending; no other copy sent` });
      clock += 5_000;
    }
    expect(second.minter.calls.receiveMessage).toEqual([]);

    // TX1 lands; Iris has not reported the mint yet.
    second.minter.state.used = true;
    second.minter.state.statuses.set(TX1, "success");
    clock += 5_000;
    expect(await second.relayer.tick()).toEqual(report({ burned: 1, tried: 1, minted: 1 }));
    expect(await row(s)).toMatchObject({ status: "minted", mintTx: TX1, mintTxsSent: [TX1] });
    expect(second.minter.calls.receiveMessage).toEqual([]);

    // Clean-up: the dead process's wait ends; the row is settled, so its late outcome changes nothing.
    endWait();
    await crashed;
    expect(await row(s)).toMatchObject({ status: "minted", mintTx: TX1 });
  });

  it("keeps a row at its attempt limit burned while a mint sent before the restart is pending", async () => {
    const s = await seedBurned();
    const first = setup({ maxAttempts: 3, minterState: { result: { txHash: TX1, status: "pending" } } });
    // Two attempts while Iris has not attested, then TX1 goes out without a receipt.
    for (let i = 0; i < 2; i++) {
      expect(await first.relayer.tick()).toMatchObject({ tried: 1, pending: 1 });
      clock += 5_000;
    }
    first.iris.replies.set(s.burnTx, [complete()]);
    await first.relayer.tick();
    await first.relayer.stop();
    expect(await row(s)).toMatchObject({ status: "burned", attempts: 2, nonce: NONCE, mintTxsSent: [TX1] });

    // TX1 is still pending. Its first status read fails, which uses the last attempt.
    const second = setup({ maxAttempts: 3, minterState: { statuses: new Map([[TX1, new PeraError("base_rpc_error", "Base Sepolia receipt read failed: timeout")]]) } });
    second.minter.state.onStatusRead = () => {
      second.minter.state.onStatusRead = undefined;
      second.minter.state.statuses.set(TX1, "pending");
    };
    clock += 5_000;
    expect(await second.relayer.tick()).toEqual(report({ burned: 1, tried: 1, pending: 1 }));
    expect(await row(s)).toMatchObject({ status: "burned", attempts: 3, lastError: `mint ${TX1} still pending; no other copy sent` });
    expect(second.minter.calls.transactionStatus).toEqual([TX1, TX1]);
    expect(second.minter.calls.receiveMessage).toEqual([]);
  });

  it("takes a mint sent before the restart as the mint once the nonce reads as used and its receipt is a success", async () => {
    const s = await seedBurned();
    const first = setup({ minterState: { result: { txHash: TX1, status: "pending" } } });
    first.iris.replies.set(s.burnTx, [complete()]);
    await first.relayer.tick();
    await first.relayer.stop();

    // TX1 has landed, and Iris has not reported a mint hash (here it does not answer at all).
    const second = setup({ minterState: { used: true, statuses: new Map([[TX1, "success"]]) } });
    second.iris.replies.set(s.burnTx, new PeraError("iris_unavailable", "Iris request failed: HTTP 503"));
    expect(await second.relayer.tick()).toEqual(report({ burned: 1, tried: 1, minted: 1 }));
    expect(await row(s)).toMatchObject({ status: "minted", mintTx: TX1, mintTxsSent: [TX1] });
    expect(second.minter.calls.receiveMessage).toEqual([]);
  });

  it("loses no hash whose write failed: memory keeps it and the next tick writes it", async () => {
    const s = await seedBurned();
    let down = true;
    const flaky: DbOrTx = {
      ...db,
      query: async <T>(sql: string, params: readonly unknown[] = []) => {
        if (down && sql.includes("mint_txs_sent")) throw new Error("connection reset");
        return db.query<T>(sql, params);
      },
    };
    const { relayer, iris, minter, logs } = setup({ db: flaky, minterState: { result: { txHash: TX1, status: "pending" } } });
    iris.replies.set(s.burnTx, [complete()]);
    expect(await relayer.tick()).toEqual(report({ burned: 1, tried: 1, pending: 1 }));
    expect(await row(s)).toMatchObject({ status: "burned", mintTxsSent: [], lastError: `mint ${TX1} sent; no receipt yet` });
    const failed = { level: "error", obj: { operationId: s.operationId, txHash: TX1, err: "connection reset" }, msg: "could not record a sent mint; memory keeps it and the next tick writes it again" };
    expect(logs.lines).toContainEqual(failed);

    // The write fails again, but memory still counts TX1: no second copy while it is pending.
    minter.state.result = { txHash: TX2, status: "pending" };
    clock += 5_000;
    expect(await relayer.tick()).toEqual(report({ burned: 1, tried: 1, pending: 1 }));
    expect(await row(s)).toMatchObject({ mintTxsSent: [], lastError: `mint ${TX1} still pending; no other copy sent` });
    expect(logs.lines.filter((l) => l.msg === failed.msg)).toHaveLength(2);

    // The database is back: the next tick writes TX1, although the row is not due yet.
    down = false;
    expect(await relayer.tick()).toEqual(report({ burned: 1 }));
    expect(await row(s)).toMatchObject({ status: "burned", mintTxsSent: [TX1] });
    expect(minter.calls.receiveMessage).toHaveLength(1);

    // So a restart knows TX1 and sends no copy while it is pending.
    const restarted = setup({ minterState: { result: { txHash: TX2, status: "pending" }, statuses: new Map([[TX1, "pending"]]) } });
    restarted.iris.replies.set(s.burnTx, [complete()]);
    clock += 5_000;
    expect(await restarted.relayer.tick()).toEqual(report({ burned: 1, tried: 1, pending: 1 }));
    expect(await row(s)).toMatchObject({ status: "burned", lastError: `mint ${TX1} still pending; no other copy sent` });
    expect(restarted.minter.calls.receiveMessage).toEqual([]);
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
