// Adapted from pera-wallet@09cf7f73:packages/core/src/stellar.ts
// Changed: endpoints, servers and fetch are injectable for tests; RPC requests time out.
import { Horizon, rpc } from "@stellar/stellar-sdk";
import { FRIENDBOT_URL, HORIZON_URL, RPC_URL } from "@pera/core";

export interface StellarEndpoints {
  rpcUrl: string;
  horizonUrl: string;
  friendbotUrl: string;
}

export interface ConfigureStellarOptions extends Partial<StellarEndpoints> {
  /** Ready-made clients (tests pass fakes). */
  rpc?: rpc.Server;
  horizon?: Horizon.Server;
  /** fetch used for Horizon data entries and Friendbot. */
  fetch?: typeof fetch;
}

/** Per-request RPC timeout; a send that times out is resolved by polling, never reported as failed. */
export const RPC_TIMEOUT_MS = 30_000;

const DEFAULT_ENDPOINTS: StellarEndpoints = { rpcUrl: RPC_URL, horizonUrl: HORIZON_URL, friendbotUrl: FRIENDBOT_URL };

let endpoints: StellarEndpoints = { ...DEFAULT_ENDPOINTS };
let rpcServer: rpc.Server | undefined;
let horizonServer: Horizon.Server | undefined;
let fetchImpl: typeof fetch | undefined;

// http only when someone points the client at a local test server.
const allowHttp = (url: string) => url.startsWith("http://");

/** Soroban RPC client (Stellar testnet unless reconfigured). */
export function getRpc(): rpc.Server {
  rpcServer ??= new rpc.Server(endpoints.rpcUrl, { timeout: RPC_TIMEOUT_MS, allowHttp: allowHttp(endpoints.rpcUrl) });
  return rpcServer;
}

/** Horizon client (Stellar testnet unless reconfigured). */
export function getHorizon(): Horizon.Server {
  horizonServer ??= new Horizon.Server(endpoints.horizonUrl, { allowHttp: allowHttp(endpoints.horizonUrl) });
  return horizonServer;
}

export const stellarEndpoints = (): Readonly<StellarEndpoints> => endpoints;

export const stellarFetch = (): typeof fetch => fetchImpl ?? globalThis.fetch;

/** Overrides endpoints or clients (tests). Changing a URL drops the cached client for it. */
export function configureStellar(opts: ConfigureStellarOptions): void {
  const next = {
    rpcUrl: opts.rpcUrl ?? endpoints.rpcUrl,
    horizonUrl: opts.horizonUrl ?? endpoints.horizonUrl,
    friendbotUrl: opts.friendbotUrl ?? endpoints.friendbotUrl,
  };
  if (next.rpcUrl !== endpoints.rpcUrl) rpcServer = undefined;
  if (next.horizonUrl !== endpoints.horizonUrl) horizonServer = undefined;
  endpoints = next;
  if (opts.rpc) rpcServer = opts.rpc;
  if (opts.horizon) horizonServer = opts.horizon;
  if (opts.fetch) fetchImpl = opts.fetch;
}

/** Back to testnet defaults and fresh clients. */
export function resetStellar(): void {
  endpoints = { ...DEFAULT_ENDPOINTS };
  rpcServer = undefined;
  horizonServer = undefined;
  fetchImpl = undefined;
}
