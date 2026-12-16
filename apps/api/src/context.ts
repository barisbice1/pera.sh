/**
 * Everything the API talks to, injected so tests can swap each one for a fake (plan 7 offline
 * layer). Code under src/ reaches the network, Privy, the database and the clock only through
 * an AppContext; nothing imports @pera/stellar's network singletons directly except
 * createStellarGateway below.
 */
import type { Logger } from "@pera/core";
import type { IrisClient } from "@pera/cctp";
import type { Db } from "@pera/db";
import type { ContractRegistry } from "@pera/policy";
import type { PrivyGateway } from "@pera/privy";
import {
  accountExists,
  fetchContractSpec,
  findAuthorizedTransfer,
  friendbot,
  getAccountSequence,
  getBalances,
  getLatestLedgerInfo,
  readGrantRecordHex,
  stellarEndpoints,
  submitTransaction,
  trySimulate,
  waitForTx,
  type AuthorizedTransferQuery,
  type AuthorizedTransferResult,
  type Balances,
  type SubmitResult,
} from "@pera/stellar";
import { findStrictSendPaths, type SoroswapClient, type StrictSendPath, type StrictSendQuery } from "@pera/swap";
import type { contract, FeeBumpTransaction, rpc, Transaction } from "@stellar/stellar-sdk";
import type { GuardedFetch, X402ClientOptions } from "@pera/x402";
import type { ApiEnv } from "./env";

/** Wall clock in epoch milliseconds; tests drive it by hand. */
export interface Clock {
  now(): number;
}

export const systemClock: Clock = { now: () => Date.now() };

/** The Stellar testnet as the API needs it (RPC + Horizon). The offline fake is src/testing/fake-chain.ts. */
export interface StellarGateway {
  /** Latest closed ledger and its close time (Unix seconds). */
  latestLedger(): Promise<{ sequence: number; closeTime: number }>;
  /** Current sequence number (string). Throws PeraError("account_not_found"). */
  accountSequence(address: string): Promise<string>;
  accountExists(address: string): Promise<boolean>;
  /** Funds a new testnet account with Friendbot (already funded counts as success). */
  friendbot(address: string): Promise<void>;
  balances(address: string, opts?: { tokens?: string[] }): Promise<Balances>;
  /** Hex of the owner's pera.grant data entry, read uncached (plan 5.3 step 5); null if absent. */
  grantRecordHex(owner: string): Promise<string | null>;
  /**
   * simulateTransaction. A failed simulation is a normal result (rpc.Api.isSimulationError), never
   * thrown; only transport errors throw.
   */
  simulate(tx: Transaction | FeeBumpTransaction): Promise<rpc.Api.SimulateTransactionResponse>;
  /**
   * Sends a signed envelope (Soroban via RPC, classic via Horizon) and waits for the result. A
   * timeout is status "unknown", never "failed" (plan 5.2). tx_bad_seq is status "failed",
   * resultCode "tx_bad_seq".
   */
  submit(signedXdr: string): Promise<SubmitResult>;
  /** Looks a hash up once (reconciliation of unknown outcomes). "unknown" = not found yet. */
  lookup(hashHex: string): Promise<SubmitResult>;
  /**
   * The settlement of a signed x402 authorization (plan 5.4), which has no hash pera could look up:
   * a SAC transfer event of `asset` from → to of `amount` in [startLedger, endLedger] whose
   * transaction carries `from`'s auth entry with `nonce`. found, absent (the window closed without
   * one), not_yet, or unavailable (the window is older than what RPC keeps, or RPC failed); RPC
   * errors never throw.
   */
  findAuthorizedTransfer(query: AuthorizedTransferQuery): Promise<AuthorizedTransferResult>;
  /** The contract's interface, from its Wasm (or the built-in SAC spec). */
  contractSpec(contractId: string): Promise<contract.Spec>;
  /** Horizon /paths/strict-send (swap B path, plan 5.4). */
  strictSendPaths(query: Omit<StrictSendQuery, "horizonUrl" | "fetch">): Promise<StrictSendPath[]>;
}

/** The real gateway over @pera/stellar (public testnet unless STELLAR_* overrides are set). */
export function createStellarGateway(): StellarGateway {
  return {
    latestLedger: () => getLatestLedgerInfo(),
    accountSequence: (address) => getAccountSequence(address),
    accountExists: (address) => accountExists(address),
    friendbot: (address) => friendbot(address),
    balances: (address, opts) => getBalances(address, opts ?? {}),
    grantRecordHex: (owner) => readGrantRecordHex(owner),
    simulate: (tx) => trySimulate(tx),
    submit: (signedXdr) => submitTransaction(signedXdr),
    lookup: (hashHex) => waitForTx(hashHex, { timeoutMs: 1, pollMs: 1 }),
    findAuthorizedTransfer: (query) => findAuthorizedTransfer(query),
    contractSpec: (contractId) => fetchContractSpec(contractId),
    strictSendPaths: (query) => findStrictSendPaths({ ...query, horizonUrl: stellarEndpoints().horizonUrl }),
  };
}

export interface AppContext {
  env: ApiEnv;
  db: Db;
  privy: PrivyGateway;
  stellar: StellarGateway;
  /** Testnet contract ids the policy and decoder know (SACs, Soroswap, CCTP). */
  registry: ContractRegistry;
  clock: Clock;
  log: Logger;
  /** null without SOROSWAP_API_KEY: swap then uses the classic path only. */
  soroswap: SoroswapClient | null;
  iris: IrisClient;
  /** SSRF-guarded fetch for every pay request (plan 5.4 pay). */
  payFetch: GuardedFetch;
  /** RPC and Horizon the x402 client builds payments with (it has its own connection). */
  x402Rpc: NonNullable<X402ClientOptions["rpcConfig"]>;
}
