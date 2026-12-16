// Adapted from pera-wallet@09cf7f73:packages/cctp/src/evm.ts
// Keeps the MessageTransmitterV2 ABI and the "Nonce already used" handling. The Privy app wallet and
// gas sponsorship are gone: the relayer's own gas account submits the mint (plan 5.7).
import { childLogger, withKeyLock } from "@pera/core";
import { BASE_SEPOLIA, CCTP } from "@pera/core/constants";
import { errorMessage, PeraError } from "@pera/core/errors";
import type { EvmAddress } from "@pera/core/types";
import {
  BaseError,
  ContractFunctionRevertedError,
  createPublicClient,
  createWalletClient,
  http,
  TransactionNotFoundError,
  TransactionReceiptNotFoundError,
  WaitForTransactionReceiptTimeoutError,
  type Hex,
  type LocalAccount,
  type Transport,
} from "viem";
import { baseSepolia } from "viem/chains";
import { toBytes32Hex } from "./bytes32";
import { parseCctpMessage } from "./message";

const log = childLogger("cctp.base");

/** MessageTransmitterV2 functions the relayer uses (circlefin/evm-cctp-contracts src/v2). */
export const MESSAGE_TRANSMITTER_V2_ABI = [
  {
    type: "function",
    name: "receiveMessage",
    stateMutability: "nonpayable",
    inputs: [
      { name: "message", type: "bytes" },
      { name: "attestation", type: "bytes" },
    ],
    outputs: [{ name: "success", type: "bool" }],
  },
  {
    // mapping(bytes32 => uint256) public usedNonces; 1 once a nonce has been received.
    type: "function",
    name: "usedNonces",
    stateMutability: "view",
    inputs: [{ name: "", type: "bytes32" }],
    outputs: [{ name: "", type: "uint256" }],
  },
] as const;

/** Each attester signature is 65 bytes; Iris concatenates them. */
const SIGNATURE_BYTES = 65;

export interface BaseMinterOptions {
  /**
   * The relayer's gas account. apps/relayer builds it from RELAYER_EVM_PRIVATE_KEY, so the key itself
   * never enters this package (plan 7: the EVM key helper is allowed only in apps/relayer).
   */
  account: LocalAccount;
  rpcUrl: string;
  /** How long to wait for the mint receipt before reporting "pending". Default 60 s. */
  receiptTimeoutMs?: number;
  /** Test hook: replaces the HTTP transport. */
  transport?: Transport;
  /** Test hook: receipt polling interval. */
  pollingIntervalMs?: number;
}

export interface MintResult {
  txHash: Hex;
  /** "pending": sent, but no receipt within receiptTimeoutMs; check usedNonces and transactionStatus later. */
  status: "success" | "reverted" | "pending";
}

/**
 * Where a sent transaction stands: mined ("success" or "reverted"), "pending" (the node holds it
 * without a receipt), or "unknown" (neither a receipt nor the transaction: dropped from the pool).
 */
export type MintTxStatus = "success" | "reverted" | "pending" | "unknown";

export interface BaseMinter {
  /** Lower-case address of the gas account. */
  address: EvmAddress;
  isNonceUsed(nonce: Hex): Promise<boolean>;
  /**
   * Simulates, then sends MessageTransmitterV2.receiveMessage; throws cctp_nonce_used if already minted.
   * onBroadcast gets the hash as soon as the transaction is sent, before the receipt wait (up to
   * receiptTimeoutMs), so a caller can record it even if the process stops during that wait. It runs
   * under the same per-account send lock and is awaited; a throw is logged and never fails the mint.
   */
  receiveMessage(message: Hex, attestation: Hex, onBroadcast?: (txHash: Hex) => void | Promise<void>): Promise<MintResult>;
  /** Receipt, else the transaction; throws base_rpc_error when the node cannot be read. */
  transactionStatus(txHash: Hex): Promise<MintTxStatus>;
  /** Wei. */
  gasBalance(): Promise<bigint>;
}

/** Decoded revert reason of a contract call, or null when the failure was not a revert. */
function revertReason(err: unknown): string | null {
  if (!(err instanceof BaseError)) return null;
  const revert = err.walk((e) => e instanceof ContractFunctionRevertedError);
  if (!(revert instanceof ContractFunctionRevertedError)) return null;
  return revert.reason ?? revert.shortMessage;
}

/** viem's full message lists the RPC URL, which may carry an API key; its shortMessage does not. */
const short = (err: unknown): string => (err instanceof BaseError ? err.shortMessage : errorMessage(err));

const isHexBytes = (v: unknown): v is Hex => typeof v === "string" && /^0x(?:[0-9a-fA-F]{2})+$/.test(v);

/** Base Sepolia mint submitter for attested burns. receiveMessage is permissionless; the recipient is in the message. */
export function createBaseMinter(opts: BaseMinterOptions): BaseMinter {
  if (!/^https?:\/\//.test(opts.rpcUrl)) throw new PeraError("invalid_rpc_url", "rpcUrl must be an http(s) URL");
  const transport = opts.transport ?? http(opts.rpcUrl, { timeout: 15_000, retryCount: 2 });
  const pollingInterval = opts.pollingIntervalMs;
  const publicClient = createPublicClient({ chain: baseSepolia, transport, ...(pollingInterval ? { pollingInterval } : {}) });
  const walletClient = createWalletClient({ account: opts.account, chain: baseSepolia, transport });
  const address = opts.account.address.toLowerCase() as EvmAddress;
  const transmitter = BASE_SEPOLIA.messageTransmitterV2;
  const receiptTimeoutMs = opts.receiptTimeoutMs ?? 60_000;

  const rpcError = (what: string, err: unknown) =>
    new PeraError("base_rpc_error", `Base Sepolia ${what} failed: ${short(err)}`, { cause: err });

  return {
    address,

    async isNonceUsed(nonce) {
      const key = toBytes32Hex(nonce);
      try {
        const used = await publicClient.readContract({ address: transmitter, abi: MESSAGE_TRANSMITTER_V2_ABI, functionName: "usedNonces", args: [key] });
        return used !== 0n;
      } catch (err) {
        throw rpcError("usedNonces read", err);
      }
    },

    async receiveMessage(message, attestation, onBroadcast) {
      if (!isHexBytes(message)) throw new PeraError("cctp_message_malformed", "message must be 0x-prefixed hex");
      if (!isHexBytes(attestation) || ((attestation.length - 2) / 2) % SIGNATURE_BYTES !== 0) {
        throw new PeraError("cctp_attestation_malformed", "attestation must be one or more 65-byte signatures in hex");
      }
      const parsed = parseCctpMessage(message);
      if (parsed.destinationDomain !== CCTP.baseSepoliaDomain) {
        throw new PeraError("cctp_wrong_destination", `message is for domain ${parsed.destinationDomain}, not Base Sepolia`, {
          details: { destinationDomain: parsed.destinationDomain, nonce: parsed.nonce },
        });
      }
      const nonce = parsed.nonce;
      // One send at a time per gas account, so viem never hands out the same EVM nonce twice.
      return withKeyLock(`base-sepolia:${address}`, async () => {
        let request;
        try {
          ({ request } = await publicClient.simulateContract({
            account: opts.account,
            address: transmitter,
            abi: MESSAGE_TRANSMITTER_V2_ABI,
            functionName: "receiveMessage",
            args: [message, attestation],
          }));
        } catch (err) {
          const reason = revertReason(err);
          if (reason !== null && /nonce already used/i.test(reason)) {
            throw new PeraError("cctp_nonce_used", "this message was already received on Base Sepolia", { cause: err, details: { nonce } });
          }
          if (reason !== null) throw new PeraError("mint_reverted", `receiveMessage would revert: ${reason}`, { cause: err, details: { nonce, reason } });
          throw rpcError("receiveMessage simulation", err);
        }

        let txHash: Hex;
        try {
          txHash = await walletClient.writeContract(request);
        } catch (err) {
          throw new PeraError("mint_send_failed", `receiveMessage could not be sent: ${short(err)}`, {
            cause: err,
            details: { nonce },
          });
        }
        log.info({ txHash, nonce }, "receiveMessage sent to Base Sepolia");
        if (onBroadcast) {
          try {
            await onBroadcast(txHash);
          } catch (err) {
            // The mint is out whatever the caller's hook did, so it is reported, never turned into an error.
            log.warn({ txHash, nonce, err: short(err) }, "onBroadcast failed; the mint was sent");
          }
        }

        try {
          const receipt = await publicClient.waitForTransactionReceipt({ hash: txHash, timeout: receiptTimeoutMs });
          if (receipt.status === "reverted") log.warn({ txHash, nonce }, "receiveMessage reverted");
          return { txHash, status: receipt.status };
        } catch (err) {
          // The transaction is out; whoever retries reads usedNonces and its status before sending again.
          if (!(err instanceof WaitForTransactionReceiptTimeoutError)) log.warn({ txHash, nonce, err: short(err) }, "receipt lookup failed");
          return { txHash, status: "pending" };
        }
      });
    },

    async transactionStatus(txHash) {
      try {
        return (await publicClient.getTransactionReceipt({ hash: txHash })).status;
      } catch (err) {
        if (!(err instanceof TransactionReceiptNotFoundError)) throw rpcError("receipt read", err);
      }
      try {
        // Found: still in the pool (or mined since the receipt read; the next read sees the receipt).
        await publicClient.getTransaction({ hash: txHash });
        return "pending";
      } catch (err) {
        if (err instanceof TransactionNotFoundError) return "unknown";
        throw rpcError("transaction read", err);
      }
    },

    async gasBalance() {
      try {
        return await publicClient.getBalance({ address: opts.account.address });
      } catch (err) {
        throw rpcError("balance read", err);
      }
    },
  };
}
