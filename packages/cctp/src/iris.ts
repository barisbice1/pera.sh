// Adapted from pera-wallet@09cf7f73:packages/cctp/src/iris.ts
// Single requests instead of one built-in polling loop (the relayer polls bridge_transfers), plus the
// fees endpoint, a process-wide rate limiter, timeouts, response validation and stable error codes.
import { CCTP } from "@pera/core/constants";
import { errorMessage, isPeraError, PeraError } from "@pera/core/errors";
import { childLogger } from "@pera/core";
import type { Hex } from "viem";
import { z } from "zod";
import { STANDARD_FINALITY_THRESHOLD } from "./constants";

const log = childLogger("cctp.iris");

/**
 * Circle's CCTP guide (resolve-stuck-attestation) allows 35 requests/s; above that every request is
 * blocked for 5 minutes with HTTP 429. Older docs and the plan say 40; 35 satisfies both.
 */
export const IRIS_MAX_REQUESTS_PER_SECOND = 35;
const BLOCK_MS = 5 * 60_000;
const DEFAULT_TIMEOUT_MS = 10_000;

export interface RateLimiter {
  /** Resolves when a request may start; throws iris_rate_limited while Iris has us blocked. */
  acquire(): Promise<void>;
  /** Stops all requests for `ms` (after a 429). */
  blockFor(ms: number): void;
}

export function createRateLimiter(opts: { perSecond: number; now?: () => number; sleep?: (ms: number) => Promise<void> }): RateLimiter {
  if (!(opts.perSecond > 0)) throw new PeraError("invalid_rate_limit", "perSecond must be positive");
  const spacing = 1000 / opts.perSecond;
  const now = opts.now ?? Date.now;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  let next = 0;
  let blockedUntil = 0;
  return {
    async acquire() {
      const t = now();
      if (t < blockedUntil) {
        throw new PeraError("iris_rate_limited", "Iris rate limit hit; requests are paused", {
          details: { retryAfterSeconds: Math.ceil((blockedUntil - t) / 1000) },
        });
      }
      // Reserve a slot synchronously so concurrent callers get distinct start times.
      const start = Math.max(t, next);
      next = start + spacing;
      if (start > t) await sleep(start - t);
    },
    blockFor(ms) {
      blockedUntil = Math.max(blockedUntil, now() + ms);
    },
  };
}

/** Shared by every client in the process, so the API or the relayer alone never exceeds the limit. */
const processLimiter = createRateLimiter({ perSecond: IRIS_MAX_REQUESTS_PER_SECOND });

export interface IrisFee {
  finalityThreshold: number;
  /** Basis points, may be fractional (1 = 0.01%). */
  minimumFee: number;
}

export interface IrisMessage {
  /** "complete" | "pending_confirmations". */
  status: string;
  /** Null until Iris has the message ("0x"). */
  message: Hex | null;
  /** Null while "PENDING". */
  attestation: Hex | null;
  eventNonce: string | null;
  cctpVersion: number | null;
  delayReason: string | null;
  /** Mint seen on the destination chain, by anyone. */
  destinationMintTxHash: Hex | null;
}

export type AttestedMessage = IrisMessage & { message: Hex; attestation: Hex };

export const isAttested = (m: IrisMessage): m is AttestedMessage => m.status === "complete" && m.message !== null && m.attestation !== null;

const FeesSchema = z.array(z.object({ finalityThreshold: z.number().int(), minimumFee: z.number().nonnegative() }));

const MessagesSchema = z.object({
  messages: z.array(
    z.object({
      status: z.string(),
      message: z.string().nullish(),
      attestation: z.string().nullish(),
      eventNonce: z.string().nullish(),
      cctpVersion: z.number().nullish(),
      delayReason: z.string().nullish(),
      destinationMintTxHash: z.string().nullish(),
    }),
  ),
});

const hexBytes = (v: string | null | undefined): Hex | null => (v && /^0x(?:[0-9a-fA-F]{2})+$/.test(v) ? (v.toLowerCase() as Hex) : null);
const txHash32 = (v: string | null | undefined): Hex | null => (v && /^0x[0-9a-fA-F]{64}$/.test(v) ? (v.toLowerCase() as Hex) : null);

function requireDomain(d: number, name: string): void {
  if (!Number.isInteger(d) || d < 0 || d > 0xffff_ffff) throw new PeraError("invalid_domain", `${name} must be a CCTP domain id`, { details: { [name]: d } });
}

/** 64 hex digits, with or without 0x → lower-case without 0x (the form Iris indexes Stellar hashes by). */
export function normaliseTxHash(hash: string): string {
  if (!/^(?:0x)?[0-9a-fA-F]{64}$/.test(hash)) throw new PeraError("invalid_tx_hash", "expected a 32-byte transaction hash in hex", { details: { hash } });
  return hash.replace(/^0x/, "").toLowerCase();
}

/** Iris messages URL for a burn (also the evidence link). */
export function irisMessagesUrl(sourceDomain: number, txHash: string, baseUrl: string = CCTP.irisUrl): string {
  requireDomain(sourceDomain, "sourceDomain");
  return `${baseUrl.replace(/\/+$/, "")}/v2/messages/${sourceDomain}?transactionHash=${normaliseTxHash(txHash)}`;
}

/** minimumFee (bps) for a finality threshold; throws if Iris does not price it. */
export function minimumFeeBps(fees: IrisFee[], finalityThreshold: number = STANDARD_FINALITY_THRESHOLD): number {
  const fee = fees.find((f) => f.finalityThreshold === finalityThreshold);
  if (!fee) throw new PeraError("iris_fee_missing", `Iris returned no fee for finality ${finalityThreshold}`, { details: { finalityThreshold } });
  return fee.minimumFee;
}

export interface IrisClientOptions {
  /** Default: the sandbox (CCTP.irisUrl). */
  baseUrl?: string;
  fetch?: typeof fetch;
  /** Per request, including the body. Default 10 s. */
  timeoutMs?: number;
  /** Default: the process-wide limiter. */
  limiter?: RateLimiter;
}

export interface IrisClient {
  /** GET /v2/burn/USDC/fees/{source}/{destination}. */
  fees(sourceDomain: number, destinationDomain: number): Promise<IrisFee[]>;
  /** GET /v2/messages/{source}?transactionHash=…; [] while Iris has not seen the burn (404). */
  messages(sourceDomain: number, txHash: string): Promise<IrisMessage[]>;
}

export function createIrisClient(opts: IrisClientOptions = {}): IrisClient {
  const base = (opts.baseUrl ?? CCTP.irisUrl).replace(/\/+$/, "");
  const doFetch = opts.fetch ?? globalThis.fetch;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const limiter = opts.limiter ?? processLimiter;

  /** null: 404 where the caller treats "not found" as empty. */
  async function getJson(path: string, opt: { notFoundIsEmpty: boolean }): Promise<unknown> {
    await limiter.acquire();
    const signal = AbortSignal.timeout(timeoutMs);
    let res: Response;
    try {
      res = await doFetch(`${base}${path}`, { headers: { accept: "application/json" }, signal });
    } catch (err) {
      throw new PeraError("iris_unavailable", `Iris request failed: ${errorMessage(err)}`, { cause: err, details: { path } });
    }
    if (!res.ok) {
      void res.body?.cancel().catch(() => {});
      if (res.status === 404 && opt.notFoundIsEmpty) return null;
      if (res.status === 429) {
        const retryAfter = Number(res.headers.get("retry-after"));
        const ms = Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : BLOCK_MS;
        limiter.blockFor(ms);
        log.warn({ path, retryAfterSeconds: ms / 1000 }, "Iris rate limit hit; pausing requests");
        throw new PeraError("iris_rate_limited", "Iris rate limit hit; requests are paused", { details: { path, retryAfterSeconds: ms / 1000 } });
      }
      throw new PeraError("iris_http_error", `Iris returned HTTP ${res.status}`, { details: { path, status: res.status } });
    }
    try {
      return await res.json();
    } catch (err) {
      // A timeout while reading the body lands here too.
      const code = err instanceof SyntaxError ? "iris_bad_response" : "iris_unavailable";
      throw new PeraError(code, `Iris response unreadable: ${errorMessage(err)}`, { cause: err, details: { path } });
    }
  }

  return {
    async fees(sourceDomain, destinationDomain) {
      requireDomain(sourceDomain, "sourceDomain");
      requireDomain(destinationDomain, "destinationDomain");
      const path = `/v2/burn/USDC/fees/${sourceDomain}/${destinationDomain}`;
      const parsed = FeesSchema.safeParse(await getJson(path, { notFoundIsEmpty: false }));
      if (!parsed.success) throw new PeraError("iris_bad_response", "unexpected Iris fees response", { details: { path, issues: parsed.error.issues.length } });
      return parsed.data;
    },

    async messages(sourceDomain, txHash) {
      requireDomain(sourceDomain, "sourceDomain");
      const path = `/v2/messages/${sourceDomain}?transactionHash=${normaliseTxHash(txHash)}`;
      const raw = await getJson(path, { notFoundIsEmpty: true });
      if (raw === null) return [];
      const parsed = MessagesSchema.safeParse(raw);
      if (!parsed.success) throw new PeraError("iris_bad_response", "unexpected Iris messages response", { details: { path, issues: parsed.error.issues.length } });
      return parsed.data.messages.map((m) => ({
        status: m.status,
        message: hexBytes(m.message),
        attestation: hexBytes(m.attestation),
        eventNonce: m.eventNonce ?? null,
        cctpVersion: m.cctpVersion ?? null,
        delayReason: m.delayReason ?? null,
        destinationMintTxHash: txHash32(m.destinationMintTxHash),
      }));
    },
  };
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Polls Iris until the burn's message is attested (scripts and live checks; the relayer polls its
 * table instead). Transient Iris errors count as "not yet"; a rate-limit block is rethrown.
 */
export async function waitForAttestation(
  iris: IrisClient,
  txHash: string,
  o: { sourceDomain?: number; intervalMs?: number; timeoutMs?: number; signal?: AbortSignal; onPoll?: (status: string) => void } = {},
): Promise<AttestedMessage> {
  const started = Date.now();
  const interval = o.intervalMs ?? 5_000;
  const timeout = o.timeoutMs ?? 240_000;
  for (;;) {
    let status = "not_found";
    try {
      const msgs = await iris.messages(o.sourceDomain ?? CCTP.stellarDomain, txHash);
      const done = msgs.find(isAttested);
      if (done) return done;
      if (msgs[0]) status = msgs[0].status;
    } catch (err) {
      if (!isPeraError(err) || (err.code !== "iris_unavailable" && err.code !== "iris_http_error")) throw err;
      status = err.code;
    }
    o.onPoll?.(status);
    if (Date.now() - started + interval > timeout) {
      throw new PeraError("iris_timeout", `no attestation for ${normaliseTxHash(txHash)} after ${timeout} ms`, { details: { lastStatus: status } });
    }
    await sleep(interval, o.signal);
  }
}
