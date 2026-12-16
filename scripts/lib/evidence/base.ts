/**
 * Base Sepolia mints, read through a viem public client (BASE_SEPOLIA_RPC_URL). The raw JSON-RPC
 * transaction, receipt and block header are stored and every check reads them, live or --offline.
 */
import { MESSAGE_TRANSMITTER_V2_ABI } from "@pera/cctp";
import { BASE_SEPOLIA } from "@pera/core/constants";
import {
  BaseError,
  createPublicClient,
  decodeEventLog,
  decodeFunctionData,
  erc20Abi,
  hexToBigInt,
  hexToNumber,
  isAddressEqual,
  zeroAddress,
  type Hex,
  type Transport,
} from "viem";
import { baseSepolia } from "viem/chains";
import { check, fail, pass, shortHash, type CheckResult } from "./checks";
import type { RelayerEntry } from "./schema";
import type { StoredBaseTx } from "./store";

/**
 * viem's shortMessage never carries the RPC URL, which may hold an API key; its full message does.
 * Plain errors here are the reader's own, which name no URL.
 */
export const viemErrorText = (e: unknown): string =>
  e instanceof BaseError ? e.shortMessage : e instanceof Error ? e.message.split("\n")[0]!.slice(0, 120) : "unknown error";

export interface BaseReader {
  /** null when the RPC serves Base Sepolia; otherwise what is wrong. Asked once per run. */
  chainProblem(): Promise<string | null>;
  /** The raw transaction, receipt and block header; null when the node has no receipt. Throws on RPC errors. */
  lookup(hash: Hex): Promise<StoredBaseTx | null>;
}

export function createBaseReader(transport: Transport): BaseReader {
  const client = createPublicClient({ chain: baseSepolia, transport });
  let chain: Promise<string | null> | undefined;
  return {
    chainProblem() {
      chain ??= client.request({ method: "eth_chainId" }).then(
        (id) => (hexToNumber(id) === baseSepolia.id ? null : `the RPC serves chain ${hexToNumber(id)}, not Base Sepolia (${baseSepolia.id})`),
        (e: unknown) => `Base Sepolia RPC: ${viemErrorText(e)}`,
      );
      return chain;
    },
    async lookup(hash) {
      const receipt = await client.request({ method: "eth_getTransactionReceipt", params: [hash] });
      if (!receipt) return null;
      const transaction = await client.request({ method: "eth_getTransactionByHash", params: [hash] });
      if (!transaction) throw new Error("the node has a receipt but not the transaction");
      const block = await client.request({ method: "eth_getBlockByNumber", params: [receipt.blockNumber, false] });
      if (!block || block.number === null || block.hash === null) throw new Error("the node does not have the receipt's block");
      return {
        network: "base-sepolia",
        transaction: transaction as unknown as StoredBaseTx["transaction"],
        receipt: receipt as unknown as StoredBaseTx["receipt"],
        block: { number: block.number, hash: block.hash, timestamp: block.timestamp },
      };
    },
  };
}

/**
 * Why a stored (or just read) Base Sepolia record cannot stand for transaction `hash` (null: it can):
 * the transaction's and the receipt's hash must both be `hash`.
 */
export function storedBaseMismatch(hash: string, tx: StoredBaseTx): string | null {
  const own = tx.transaction.hash.toLowerCase();
  if (own !== hash) return `it is the record of transaction ${shortHash(own)}`;
  const receipt = tx.receipt.transactionHash.toLowerCase();
  if (receipt !== hash) return `its receipt is for transaction ${shortHash(receipt)}`;
  return null;
}

/** UTC date of the block that holds the transaction. */
export const baseTxDate = (tx: StoredBaseTx): string => new Date(hexToNumber(tx.block.timestamp as Hex) * 1000).toISOString().slice(0, 10);

interface Mint {
  to: string;
  value: bigint;
}

/** USDC Transfer events from the zero address in the receipt, i.e. what the mint created. */
function usdcMints(tx: StoredBaseTx): { transfers: number; mints: Mint[] } {
  let transfers = 0;
  const mints: Mint[] = [];
  for (const raw of tx.receipt.logs) {
    const log = raw as { address?: unknown; topics?: unknown; data?: unknown };
    if (typeof log.address !== "string" || !Array.isArray(log.topics) || typeof log.data !== "string") continue;
    if (!/^0x[0-9a-fA-F]{40}$/.test(log.address) || !isAddressEqual(log.address as Hex, BASE_SEPOLIA.usdc)) continue;
    try {
      const ev = decodeEventLog({ abi: erc20Abi, eventName: "Transfer", topics: log.topics as [Hex, ...Hex[]], data: log.data as Hex });
      transfers += 1;
      if (isAddressEqual(ev.args.from, zeroAddress)) mints.push({ to: ev.args.to.toLowerCase(), value: ev.args.value });
    } catch {
      // Approval or another event of the USDC contract.
    }
  }
  return { transfers, mints };
}

/** 6-decimal USDC base units → "0.3". */
const usdc = (units: bigint): string => {
  const whole = units / 1_000_000n;
  const frac = (units % 1_000_000n).toString().padStart(6, "0").replace(/0+$/, "");
  return frac ? `${whole}.${frac}` : `${whole}`;
};

/**
 * A mint is evidence when it succeeded, called MessageTransmitterV2.receiveMessage with exactly the
 * message Iris attested for the burn, and the USDC it created went to the registered address.
 */
export function checkMint(entry: RelayerEntry, tx: StoredBaseTx, ctx: { evmAddress: string; irisMessage: Hex | null }): CheckResult[] {
  const checks: CheckResult[] = [];
  const status = tx.receipt.status;
  checks.push(check("successful", status === "0x1", "receipt status success", `receipt status ${status === "0x0" ? "reverted" : status}`));
  const date = baseTxDate(tx);
  checks.push(check("date", date === entry.date, `block time ${date}`, `the block is dated ${date}, the manifest says ${entry.date}`));

  const to = tx.transaction.to;
  let message: Hex | null = null;
  try {
    const call = decodeFunctionData({ abi: MESSAGE_TRANSMITTER_V2_ABI, data: tx.transaction.input as Hex });
    if (call.functionName === "receiveMessage") message = call.args[0].toLowerCase() as Hex;
  } catch {
    // Not a MessageTransmitterV2 call.
  }
  const toTransmitter = to !== null && /^0x[0-9a-fA-F]{40}$/.test(to) && isAddressEqual(to as Hex, BASE_SEPOLIA.messageTransmitterV2);
  checks.push(
    check(
      "operation",
      toTransmitter && message !== null,
      `receiveMessage on MessageTransmitterV2 ${BASE_SEPOLIA.messageTransmitterV2}`,
      !toTransmitter ? `the transaction goes to ${to ?? "(contract creation)"}, not MessageTransmitterV2` : "the input is not receiveMessage(message, attestation)",
    ),
  );

  if (message === null) checks.push(fail("message", "no receiveMessage input to compare"));
  else if (ctx.irisMessage === null) checks.push(fail("message", "Iris has no attested message for the burn to compare with"));
  else checks.push(check("message", message === ctx.irisMessage.toLowerCase(), "the mint carried the message Iris attested for the burn", "the mint carried a different CCTP message than Iris attested for the burn"));

  const { transfers, mints } = usdcMints(tx);
  checks.push(check("contract", transfers > 0, `USDC ${BASE_SEPOLIA.usdc} Transfer emitted`, `no Transfer from USDC ${BASE_SEPOLIA.usdc} in the receipt`));
  const want = ctx.evmAddress.toLowerCase();
  const toOwner = mints.filter((m) => m.to === want);
  const others = mints.filter((m) => m.to !== want).map((m) => `${usdc(m.value)} to ${m.to}`);
  const minted = toOwner.reduce((sum, m) => sum + m.value, 0n);
  checks.push(
    toOwner.length > 0
      ? pass("recipient", `minted ${usdc(minted)} USDC to the registered address ${want}${others.length ? `; also ${others.join(", ")}` : ""}`)
      : fail("recipient", mints.length ? `USDC was minted to ${mints.map((m) => m.to).join(", ")}, not the registered address ${want}` : "no USDC was minted"),
  );
  return checks;
}

/** Block number of the stored receipt (for messages). */
export const baseBlock = (tx: StoredBaseTx): bigint => hexToBigInt(tx.receipt.blockNumber as Hex);

export const describeBaseTx = (tx: StoredBaseTx): string => `block ${baseBlock(tx)} (${shortHash(tx.block.hash)})`;
