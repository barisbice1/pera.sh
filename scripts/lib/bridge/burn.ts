/**
 * A burn's state on both chains, read only (plan 8, the owner without pera; plan 5.7): Iris's message
 * for the Stellar burn (domain 27), checked against what pera burns, and whether Base Sepolia's
 * MessageTransmitterV2 has received its nonce. Plus the receiveMessage call itself: pera burns with
 * destination_caller zero, so anyone, the owner included, can mint from any Base Sepolia wallet.
 */
import {
  bytes32ToEvmAddress,
  checkMessage,
  isAttested,
  MESSAGE_TRANSMITTER_V2_ABI,
  parseCctpMessage,
  type CctpMessage,
  type IrisClient,
  type IrisMessage,
  type MessageCheck,
  type MessageExpectations,
} from "@pera/cctp";
import { BASE_SEPOLIA, CCTP } from "@pera/core/constants";
import { errorMessage } from "@pera/core/errors";
import { BaseError, createPublicClient, encodeFunctionData, type Hex, type Transport } from "viem";
import { baseSepolia } from "viem/chains";

const TRANSMITTER = BASE_SEPOLIA.messageTransmitterV2 as Hex;

/** viem's full message lists the RPC URL, which may carry an API key in its path; its shortMessage does not. */
const rpcText = (err: unknown): string => (err instanceof BaseError ? err.shortMessage : errorMessage(err));

/** What a wallet needs to send the mint: no value, any sender. */
export interface ReceiveCall {
  chainId: number;
  to: Hex;
  data: Hex;
  value: "0";
}

export function receiveMessageCall(message: Hex, attestation: Hex): ReceiveCall {
  return {
    chainId: BASE_SEPOLIA.chainId,
    to: TRANSMITTER,
    data: encodeFunctionData({ abi: MESSAGE_TRANSMITTER_V2_ABI, functionName: "receiveMessage", args: [message, attestation] }),
    value: "0",
  };
}

/** Read-only Base Sepolia access: no account, no signing. */
export interface BaseReader {
  chainId(): Promise<number>;
  /** MessageTransmitterV2.usedNonces(nonce) is 1 once the message was received, by anyone. */
  isNonceUsed(nonce: Hex): Promise<boolean>;
}

export function createBaseReader(transport: Transport): BaseReader {
  const client = createPublicClient({ chain: baseSepolia, transport });
  return {
    chainId: () => client.getChainId(),
    async isNonceUsed(nonce) {
      const used = await client.readContract({ address: TRANSMITTER, abi: MESSAGE_TRANSMITTER_V2_ABI, functionName: "usedNonces", args: [nonce] });
      return used !== 0n;
    },
  };
}

/** The expectations a burn is checked against; the mint recipient only when the owner names one. */
export type BurnExpectations = Omit<MessageExpectations, "mintRecipient" | "destinationDomain"> & { mintRecipient?: string };

export interface BurnMessage {
  iris: IrisMessage;
  /** null until Iris has the message, or when it does not parse (parseError). */
  parsed: CctpMessage | null;
  parseError: string | null;
  /** null until attested. */
  check: MessageCheck | null;
  /** The EVM address the message mints to. */
  mintRecipient: string | null;
  /** null when not read: not attested, the checks failed, or the read failed (nonceError). */
  nonceUsed: boolean | null;
  nonceError: string | null;
}

/**
 * Iris's messages for `burnTx` with each attested one checked (destination domain 6 and pera's burn
 * fields, plus the mint recipient and amount when given) and, for those that pass, usedNonces on Base
 * Sepolia. An empty list: Iris has not seen the burn. Iris errors are thrown; Base Sepolia errors are
 * reported per message, since the attestation alone is enough to mint.
 */
export async function inspectBurn(p: { iris: IrisClient; base: BaseReader; burnTx: string; expect?: BurnExpectations }): Promise<BurnMessage[]> {
  const found = await p.iris.messages(CCTP.stellarDomain, p.burnTx);
  let chainProblem: string | null | undefined;
  const chainCheck = async (): Promise<string | null> => {
    if (chainProblem !== undefined) return chainProblem;
    try {
      const id = await p.base.chainId();
      chainProblem = id === BASE_SEPOLIA.chainId ? null : `BASE_SEPOLIA_RPC_URL answers chain id ${id}, not Base Sepolia (${BASE_SEPOLIA.chainId})`;
    } catch (err) {
      chainProblem = `Base Sepolia RPC: ${rpcText(err)}`;
    }
    return chainProblem;
  };

  const out: BurnMessage[] = [];
  for (const iris of found) {
    const entry: BurnMessage = { iris, parsed: null, parseError: null, check: null, mintRecipient: null, nonceUsed: null, nonceError: null };
    out.push(entry);
    if (iris.message === null) continue;
    try {
      entry.parsed = parseCctpMessage(iris.message);
    } catch (err) {
      entry.parseError = errorMessage(err);
      continue;
    }
    entry.mintRecipient = bytes32ToEvmAddress(entry.parsed.body.mintRecipient) ?? entry.parsed.body.mintRecipient;
    if (!isAttested(iris)) continue;
    const { mintRecipient, ...rest }: BurnExpectations = p.expect ?? {};
    entry.check = checkMessage(entry.parsed, { ...rest, destinationDomain: CCTP.baseSepoliaDomain, mintRecipient: mintRecipient ?? entry.parsed.body.mintRecipient });
    if (!entry.check.ok) continue;
    const problem = await chainCheck();
    if (problem) {
      entry.nonceError = problem;
      continue;
    }
    try {
      entry.nonceUsed = await p.base.isNonceUsed(entry.parsed.nonce);
    } catch (err) {
      entry.nonceError = `usedNonces: ${rpcText(err)}`;
    }
  }
  return out;
}
