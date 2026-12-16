/**
 * The relayer loop (plan 5.7, D2.6): every burned bridge_transfers row is taken to Base Sepolia.
 * Iris messages for the burn transaction → the attested message must be exactly the recorded burn
 * (destination domain 6, the row's mint_recipient and amount; pera's defaults for sender, token,
 * caller and finality) → usedNonces → MessageTransmitterV2.receiveMessage → minted with the mint
 * hash. @pera/cctp relayBurn does those checks, never sends a mint for a used nonce and never sends
 * a copy while the last one is pending; this module schedules it and writes the outcome.
 *
 * A transfer is failed only when, as far as the relayer can tell, its mint cannot have landed: a used
 * nonce (or one that cannot be read) and a sent mint that is still pending keep it burned. Checks on
 * a mint in flight or on a mint hash Iris has not reported yet are not attempts.
 *
 * The state lives in the row, so a restart resumes where the last process stopped: status, attempts,
 * updated_at, what Iris attested (nonce, message, attestation) and mint_txs_sent, the receiveMessage
 * hashes sent for the row. A hash is written as soon as its transaction is broadcast, before the receipt
 * wait (up to 60 s), so a crash during that wait keeps it. After a restart the relayer therefore sends
 * no copy while a mint from before the restart is pending, keeps a row at its attempt limit burned
 * while such a mint is pending, and takes it as the mint once its receipt is a success (a copy that
 * reverts is never taken as the mint).
 *
 * What a restart still loses: a hash not yet in the row, because its write failed (memory keeps it for
 * this process and the next tick writes it again) or the process stopped between the broadcast and the
 * write. A second copy may then go out while the first is pending; only one lands. And the number of
 * progress checks, which stretches the polling interval like attempts do: it lives in memory only, so
 * after a restart a row with a mint in flight is polled at the short interval again.
 */
import { CCTP } from "@pera/core/constants";
import { errorMessage, isPeraError } from "@pera/core/errors";
import {
  formatProblems,
  relayBurn,
  successfulMint,
  type AttestedBurn,
  type BaseMinter,
  type IrisClient,
  type MintTxStatus,
  type RelayOutcome,
} from "@pera/cctp";
import { listBurnedTransfers, markTransferFailed, markTransferMinted, recordMintSent, recordTransferAttempt, type BridgeTransfer, type DbOrTx } from "@pera/db";
import type { Hex } from "viem";

/** The logger calls the relayer makes (pino's Logger fits). Fields never carry the key or a database URL. */
export interface RelayerLog {
  debug(obj: object, msg: string): void;
  info(obj: object, msg: string): void;
  warn(obj: object, msg: string): void;
  error(obj: object, msg: string): void;
}

export interface RelayerOptions {
  /** The relayer's database (restricted role: bridge_transfers only). */
  db: DbOrTx;
  iris: Pick<IrisClient, "messages">;
  minter: Pick<BaseMinter, "address" | "isNonceUsed" | "receiveMessage" | "transactionStatus" | "gasBalance">;
  log: RelayerLog;
  /** Epoch ms (default Date.now); tests drive it. */
  now?: () => number;
  /** Loop interval and base of the retry backoff (default 5 s). */
  pollMs?: number;
  /** Attempts on the poll interval before the wait doubles (default 12: the first minute at 5 s). */
  fastAttempts?: number;
  /** Longest wait between two attempts (default 10 minutes). */
  maxBackoffMs?: number;
  /**
   * Attempts after which a transfer is given up as failed (default 60: about 7 hours with the defaults).
   * Checks on a mint in flight or on a mint hash not reported yet are not attempts, and a transfer is
   * not given up while its nonce reads as used (or cannot be read) or a mint sent for it is pending,
   * including one sent before a restart (the row keeps the hashes).
   */
  maxAttempts?: number;
  /** Warn when the gas account holds less than this, in wei (default 0.002 ETH). */
  gasWarnWei?: bigint;
  /** How often the gas balance is read (default 10 minutes). */
  gasCheckMs?: number;
  /**
   * Burned rows read per tick, oldest first (default 500, the most listBurnedTransfers returns).
   * Rows still in their backoff take a place too, so a newer row waits while this many older ones are pending.
   */
  batchSize?: number;
}

/** What one row ended up as in a tick. */
export type RowResult = "minted" | "failed" | "pending";

export interface TickReport {
  /** Burned rows read. */
  burned: number;
  /** Rows whose backoff had passed. */
  tried: number;
  minted: number;
  failed: number;
  pending: number;
  /** Rows whose outcome could not be written (database errors); tried again next tick. */
  errors: number;
}

export interface Relayer {
  /** One pass over the burned rows. Not re-entrant: a call during a tick waits for that tick. */
  tick(): Promise<TickReport>;
  /** Runs tick() now and then every pollMs after each tick ends. */
  start(): void;
  /** Stops scheduling; the row in progress finishes, then the promise resolves. */
  stop(): Promise<void>;
  readonly running: boolean;
}

const DEFAULTS = {
  pollMs: 5_000,
  fastAttempts: 12,
  maxBackoffMs: 10 * 60_000,
  maxAttempts: 60,
  gasWarnWei: 2_000_000_000_000_000n,
  gasCheckMs: 10 * 60_000,
  batchSize: 500,
};

/**
 * Wait after `attempts` attempts before the next one: none before the first, pollMs for the first
 * `fastAttempts`, then doubling up to maxBackoffMs.
 */
export function retryDelayMs(attempts: number, o: { pollMs: number; fastAttempts: number; maxBackoffMs: number } = DEFAULTS): number {
  if (attempts <= 0) return 0;
  const doublings = Math.min(Math.max(0, attempts - o.fastAttempts), 30);
  return Math.min(o.pollMs * 2 ** doublings, o.maxBackoffMs);
}

/** Error text for bridge_transfers.last_error and logs: code and message, never a stack or a URL with credentials. */
function describe(err: unknown): string {
  return isPeraError(err) ? `${err.code}: ${err.message}` : errorMessage(err);
}

const attestedFields = (a: AttestedBurn | null) => (a === null ? {} : { nonce: a.nonce, message: a.message, attestation: a.attestation });

const WAITING_FOR_IRIS = "minted on Base Sepolia; waiting for Iris to report the mint transaction";
const stillPending = (txHash: Hex) => `mint ${txHash} still pending; no other copy sent`;

export function createRelayer(opts: RelayerOptions): Relayer {
  const { db, iris, minter, log } = opts;
  const now = opts.now ?? Date.now;
  const o = { ...DEFAULTS, ...definedOnly(opts) };
  /** receiveMessage hashes this process sent per operation id, oldest first, in lower case; persistSent copies them to the row. */
  const sent = new Map<string, Hex[]>();
  /** Progress checks per operation id: they stretch the polling interval like attempts, without being attempts. */
  const checks = new Map<string, number>();
  let lastGasCheck = Number.NEGATIVE_INFINITY;
  let inFlight: Promise<TickReport> | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let active = false;
  let stopping = false;

  const at = () => new Date(now());
  const ids = (row: BridgeTransfer) => ({ userId: row.userId, operationId: row.operationId });
  const isDue = (row: BridgeTransfer) => Date.parse(row.updatedAt) + retryDelayMs(row.attempts + (checks.get(row.operationId) ?? 0), o) <= now();

  function remember(row: BridgeTransfer, txHash: Hex): void {
    const hash = txHash.toLowerCase() as Hex;
    const hashes = sent.get(row.operationId) ?? [];
    if (!hashes.includes(hash)) hashes.push(hash);
    sent.set(row.operationId, hashes);
  }

  /**
   * The receiveMessage hashes known for the row, oldest first: those only the row holds (an earlier
   * process sent them, so they are older), then this process's in the order it sent them.
   */
  function knownSent(row: BridgeTransfer): Hex[] {
    const mine = sent.get(row.operationId) ?? [];
    return [...(row.mintTxsSent as Hex[]).filter((h) => !mine.includes(h)), ...mine];
  }

  /**
   * Writes this process's hashes that the row does not hold yet, oldest first. It stops at the first
   * failure, so the row keeps the send order; memory still has the hash and the next tick writes it.
   * inRow: the hashes the row holds, updated as writes succeed. Never throws.
   */
  async function persistSent(row: BridgeTransfer, inRow: Set<string>): Promise<void> {
    for (const txHash of sent.get(row.operationId) ?? []) {
      if (inRow.has(txHash)) continue;
      let updated: BridgeTransfer | null;
      try {
        updated = await recordMintSent(db, { ...ids(row), txHash });
      } catch (err) {
        log.error({ operationId: row.operationId, txHash, err: describe(err) }, "could not record a sent mint; memory keeps it and the next tick writes it again");
        return;
      }
      // No longer burned: settled meanwhile, so the hash is not needed any more.
      if (updated === null) return;
      for (const h of updated.mintTxsSent) inRow.add(h);
    }
  }

  function forget(row: BridgeTransfer): void {
    sent.delete(row.operationId);
    checks.delete(row.operationId);
  }

  async function checkGas(): Promise<void> {
    if (now() - lastGasCheck < o.gasCheckMs) return;
    lastGasCheck = now();
    try {
      const wei = await minter.gasBalance();
      const fields = { gasAccount: minter.address, balanceWei: wei.toString(), warnBelowWei: o.gasWarnWei.toString() };
      if (wei < o.gasWarnWei) log.warn(fields, "relayer gas balance is low: top up the Base Sepolia gas account");
      else log.debug(fields, "relayer gas balance");
    } catch (err) {
      log.warn({ gasAccount: minter.address, err: describe(err) }, "could not read the relayer gas balance");
    }
  }

  async function giveUp(row: BridgeTransfer, error: string, attested: AttestedBurn | null): Promise<RowResult> {
    // Keep what Iris attested: with it anyone can still relay the message by hand.
    if (attested) await recordTransferAttempt(db, { ...ids(row), error, ...attestedFields(attested), now: at() });
    await markTransferFailed(db, { ...ids(row), error, now: at() });
    forget(row);
    log.warn({ operationId: row.operationId, error }, "bridge transfer failed");
    return "failed";
  }

  async function markMinted(row: BridgeTransfer, mintTx: Hex, attested: AttestedBurn | null, alreadyUsed: boolean): Promise<RowResult> {
    await markTransferMinted(db, { ...ids(row), mintTx, ...attestedFields(attested), now: at() });
    forget(row);
    log.info({ operationId: row.operationId, mintTx, alreadyUsed }, "bridge transfer minted on Base Sepolia");
    return "minted";
  }

  /** A mint in flight or a mint hash not reported yet: noted on the row without counting an attempt. */
  async function noteProgress(row: BridgeTransfer, note: string, attested: AttestedBurn | null): Promise<RowResult> {
    const updated = await recordTransferAttempt(db, { ...ids(row), error: note, ...attestedFields(attested), countAttempt: false, now: at() });
    if (updated === null) forget(row);
    else checks.set(row.operationId, (checks.get(row.operationId) ?? 0) + 1);
    log.debug({ operationId: row.operationId, note }, "bridge transfer not settled yet");
    return "pending";
  }

  async function retryLater(row: BridgeTransfer, error: string, attested: AttestedBurn | null): Promise<RowResult> {
    const updated = await recordTransferAttempt(db, { ...ids(row), error, ...attestedFields(attested), now: at() });
    // No longer burned: something else settled it meanwhile.
    if (updated === null) {
      forget(row);
      return "pending";
    }
    if (updated.attempts < o.maxAttempts) {
      log.debug({ operationId: row.operationId, attempts: updated.attempts, error }, "bridge transfer not minted yet");
      return "pending";
    }
    return outOfAttempts(row, updated.attempts, error, attested);
  }

  /**
   * Out of attempts: failed only when the mint cannot have landed or still land. A used nonce makes the
   * row minted (with a sent mint whose receipt is a success) or leaves it waiting for Iris's hash; a
   * sent mint still pending keeps it waiting; a read that fails leaves it for the next tick. Sent mints
   * are the row's and this process's, so one sent before a restart counts too.
   */
  async function outOfAttempts(row: BridgeTransfer, attempts: number, error: string, attested: AttestedBurn | null): Promise<RowResult> {
    const sentTxs = knownSent(row);
    const keep = (reason: string): RowResult => {
      log.warn({ operationId: row.operationId, attempts, error, reason }, "bridge transfer out of attempts, but its mint may have landed: not given up");
      return "pending";
    };
    if (attested) {
      let used: boolean;
      try {
        used = await minter.isNonceUsed(attested.nonce);
      } catch (err) {
        return keep(`usedNonces could not be read: ${describe(err)}`);
      }
      if (used) {
        const mintTx = await successfulMint(minter, sentTxs);
        return mintTx === null ? noteProgress(row, WAITING_FOR_IRIS, attested) : markMinted(row, mintTx, attested, true);
      }
    }
    const last = sentTxs.at(-1);
    if (last !== undefined) {
      let status: MintTxStatus;
      try {
        status = await minter.transactionStatus(last);
      } catch (err) {
        return keep(`the status of mint ${last} could not be read: ${describe(err)}`);
      }
      if (status === "pending") return noteProgress(row, stillPending(last), attested);
      if (status === "success") return markMinted(row, last, attested, true);
    }
    return giveUp(
      row,
      `gave up after ${attempts} attempts: ${error}. The burn is final on Stellar; its attested message can still be received on Base Sepolia by anyone.`,
      null,
    );
  }

  /** known: the attested burn known in this tick (the row's saved message, then Iris's). */
  async function settle(row: BridgeTransfer, outcome: RelayOutcome, known: AttestedBurn | null): Promise<RowResult> {
    switch (outcome.status) {
      case "waiting":
        return retryLater(row, outcome.irisStatus === null ? "Iris has not seen the burn yet" : `Iris: ${outcome.irisStatus}`, known);
      case "rejected":
        return giveUp(row, `the attested message does not match the recorded burn, so it was not minted: ${formatProblems(outcome.problems)}`, outcome.attested);
      case "reverted":
        return retryLater(row, `mint ${outcome.txHash} reverted`, outcome.attested);
      case "submitted":
        return noteProgress(row, `mint ${outcome.txHash} sent; no receipt yet`, outcome.attested);
      case "in_flight":
        return noteProgress(row, stillPending(outcome.txHash), outcome.attested);
      case "minted":
        // The nonce is used (a mint whose hash a restart lost, a copy that lost the race, someone else's)
        // but no hash is known yet: Iris reports it shortly. Never given up: the USDC has arrived.
        if (outcome.txHash === null) return noteProgress(row, WAITING_FOR_IRIS, outcome.attested);
        return markMinted(row, outcome.txHash, outcome.attested, outcome.alreadyUsed);
    }
  }

  /** inRow: the sent hashes the row holds (persistSent). */
  async function relayOne(row: BridgeTransfer, inRow: Set<string>): Promise<RowResult> {
    if (row.burnTx === null || row.mintRecipient === null || row.destDomain !== CCTP.baseSepoliaDomain) {
      return giveUp(row, `not a burn to Base Sepolia (dest_domain ${row.destDomain ?? "missing"}): the relayer mints only on domain ${CCTP.baseSepoliaDomain}`, null);
    }
    let known = null as AttestedBurn | null;
    let outcome: RelayOutcome;
    try {
      outcome = await relayBurn({
        iris,
        minter,
        burnTxHash: row.burnTx,
        expect: { destinationDomain: CCTP.baseSepoliaDomain, mintRecipient: row.mintRecipient, amountStroops: BigInt(row.amount) },
        saved: row,
        sent: knownSent(row),
        onAttested: (attested) => (known = attested),
        // Runs once the mint is broadcast, before the receipt wait: memory first, then the row.
        onSent: async (txHash) => {
          remember(row, txHash);
          await persistSent(row, inRow);
        },
      });
    } catch (err) {
      // Iris or Base Sepolia unreachable, a malformed message, a reverting simulation: try again later.
      return retryLater(row, describe(err), known);
    }
    return settle(row, outcome, known);
  }

  async function runTick(): Promise<TickReport> {
    await checkGas();
    const rows = await listBurnedTransfers(db, { limit: o.batchSize });
    const report: TickReport = { burned: rows.length, tried: 0, minted: 0, failed: 0, pending: 0, errors: 0 };
    for (const row of rows) {
      if (stopping) break;
      // A hash whose write failed on an earlier tick reaches the row now, whether or not the row is due.
      const inRow = new Set(row.mintTxsSent);
      await persistSent(row, inRow);
      if (!isDue(row)) continue;
      report.tried++;
      try {
        report[await relayOne(row, inRow)]++;
      } catch (err) {
        report.errors++;
        log.error({ operationId: row.operationId, err: describe(err) }, "could not write a bridge transfer outcome");
      }
    }
    if (report.tried > 0) log.debug({ ...report }, "relayer tick");
    return report;
  }

  function schedule(delayMs: number): void {
    timer = setTimeout(() => {
      timer = null;
      void tick()
        .catch((err: unknown) => log.error({ err: describe(err) }, "relayer tick failed"))
        .finally(() => {
          if (active) schedule(o.pollMs);
        });
    }, delayMs);
  }

  function tick(): Promise<TickReport> {
    inFlight ??= runTick().finally(() => {
      inFlight = null;
    });
    return inFlight;
  }

  return {
    tick,
    start() {
      if (active) return;
      active = true;
      stopping = false;
      schedule(0);
    },
    async stop() {
      active = false;
      stopping = true;
      if (timer) clearTimeout(timer);
      timer = null;
      await inFlight?.catch(() => undefined);
      stopping = false;
    },
    get running() {
      return active;
    },
  };
}

/** Option values the caller set (undefined keeps the default). */
function definedOnly(opts: RelayerOptions): Partial<typeof DEFAULTS> {
  const out: Partial<typeof DEFAULTS> = {};
  for (const key of Object.keys(DEFAULTS) as (keyof typeof DEFAULTS)[]) {
    const v = opts[key];
    if (v !== undefined) (out as Record<string, unknown>)[key] = v;
  }
  return out;
}
