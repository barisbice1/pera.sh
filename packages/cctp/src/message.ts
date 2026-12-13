import { CCTP, USDC } from "@pera/core/constants";
import { PeraError } from "@pera/core/errors";
import { bytesToHex, hexToBytes, type Hex } from "viem";
import { recipientToBytes32, stellarAddressToBytes32 } from "./bytes32";
import { BASE_SEPOLIA_TOKEN_MESSENGER_V2, BURN_MESSAGE_VERSION, CCTP_MESSAGE_VERSION, STANDARD_FINALITY_THRESHOLD, ZERO_BYTES32 } from "./constants";

/**
 * CCTP V2 message header offsets (bytes). Same in circlefin/evm-cctp-contracts MessageV2.sol and
 * circlefin/stellar-cctp cctp-utils message/mod.rs. uintN fields are big-endian.
 */
export const MESSAGE_OFFSETS = {
  version: 0,
  sourceDomain: 4,
  destinationDomain: 8,
  nonce: 12,
  sender: 44,
  recipient: 76,
  destinationCaller: 108,
  minFinalityThreshold: 140,
  finalityThresholdExecuted: 144,
  body: 148,
} as const;

/** BurnMessageV2 body offsets (bytes), relative to the start of the body. */
export const BURN_BODY_OFFSETS = {
  version: 0,
  burnToken: 4,
  mintRecipient: 36,
  amount: 68,
  messageSender: 100,
  maxFee: 132,
  feeExecuted: 164,
  expirationBlock: 196,
  hookData: 228,
} as const;

/** The mint recipient occupies bytes [184, 216) of the raw message: 148 + 36. */
export const MINT_RECIPIENT_RANGE = [MESSAGE_OFFSETS.body + BURN_BODY_OFFSETS.mintRecipient, MESSAGE_OFFSETS.body + BURN_BODY_OFFSETS.mintRecipient + 32] as const;

export interface BurnMessageBody {
  version: number;
  /** Source-chain token as bytes32 (for Stellar: the USDC SAC's contract hash). */
  burnToken: Hex;
  mintRecipient: Hex;
  /** 6 decimals. */
  amount: bigint;
  /** Who called deposit_for_burn, as bytes32 (for a G… account: its ed25519 key). */
  messageSender: Hex;
  /** 6 decimals. */
  maxFee: bigint;
  /** Set by Iris when it attests; zero in the source-chain event. */
  feeExecuted: bigint;
  expirationBlock: bigint;
  /** "0x" when empty. */
  hookData: Hex;
}

export interface CctpMessage {
  version: number;
  sourceDomain: number;
  destinationDomain: number;
  /** Assigned by Iris; the key of MessageTransmitterV2.usedNonces. */
  nonce: Hex;
  /** Source TokenMessenger as bytes32. */
  sender: Hex;
  /** Destination TokenMessenger as bytes32. */
  recipient: Hex;
  destinationCaller: Hex;
  minFinalityThreshold: number;
  finalityThresholdExecuted: number;
  body: BurnMessageBody;
}

const MIN_LENGTH = MESSAGE_OFFSETS.body + BURN_BODY_OFFSETS.hookData;

/** Parses an attested CCTP V2 burn message (Iris `message`, 0x-hex). */
export function parseCctpMessage(hex: string): CctpMessage {
  if (typeof hex !== "string" || !/^0x(?:[0-9a-fA-F]{2})*$/.test(hex)) {
    throw new PeraError("cctp_message_malformed", "message must be 0x-prefixed hex made of whole bytes");
  }
  const bytes = hexToBytes(hex as Hex);
  if (bytes.length < MIN_LENGTH) {
    throw new PeraError("cctp_message_malformed", `a CCTP V2 burn message has at least ${MIN_LENGTH} bytes, got ${bytes.length}`);
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const u32 = (at: number): number => view.getUint32(at);
  const b32 = (at: number): Hex => bytesToHex(bytes.subarray(at, at + 32));
  const u256 = (at: number): bigint => BigInt(b32(at));
  const H = MESSAGE_OFFSETS;
  const B = BURN_BODY_OFFSETS;
  const body = H.body;
  return {
    version: u32(H.version),
    sourceDomain: u32(H.sourceDomain),
    destinationDomain: u32(H.destinationDomain),
    nonce: b32(H.nonce),
    sender: b32(H.sender),
    recipient: b32(H.recipient),
    destinationCaller: b32(H.destinationCaller),
    minFinalityThreshold: u32(H.minFinalityThreshold),
    finalityThresholdExecuted: u32(H.finalityThresholdExecuted),
    body: {
      version: u32(body + B.version),
      burnToken: b32(body + B.burnToken),
      mintRecipient: b32(body + B.mintRecipient),
      amount: u256(body + B.amount),
      messageSender: b32(body + B.messageSender),
      maxFee: u256(body + B.maxFee),
      feeExecuted: u256(body + B.feeExecuted),
      expirationBlock: u256(body + B.expirationBlock),
      hookData: bytesToHex(bytes.subarray(body + B.hookData)),
    },
  };
}

export interface MessageExpectations {
  /** 6 (Base Sepolia) for every pera bridge. */
  destinationDomain: number;
  /** The registered EVM address, or its bytes32 form. */
  mintRecipient: string;
  /** Stroops the owner burned (multiple of 10); compared with the 6-decimal amount × 10. */
  amountStroops?: bigint;
  /** Owner account (G…) that signed deposit_for_burn. */
  messageSender?: string;
  /** Stroops; compared with the 6-decimal maxFee × 10. */
  maxFee?: bigint;
  // The rest default to what every pera burn carries.
  sourceDomain?: number;
  /** Source TokenMessengerMinter (C…). */
  sender?: string;
  /** Burned token (C…). */
  burnToken?: string;
  /** Destination TokenMessengerV2, bytes32 or EVM address. */
  recipient?: string;
  destinationCaller?: string;
  minFinalityThreshold?: number;
  hookData?: Hex;
}

export interface MessageProblem {
  field: string;
  expected: string;
  actual: string;
}

export interface MessageCheck {
  ok: boolean;
  problems: MessageProblem[];
}

/**
 * Compares an attested message with what pera burned. The relayer spends gas only when ok is true;
 * any difference means the message is not the burn recorded for this transfer.
 */
export function checkMessage(msg: CctpMessage, expect: MessageExpectations): MessageCheck {
  const problems: MessageProblem[] = [];
  const same = (field: string, expected: string | number | bigint, actual: string | number | bigint): void => {
    if (String(expected) !== String(actual)) problems.push({ field, expected: String(expected), actual: String(actual) });
  };

  same("version", CCTP_MESSAGE_VERSION, msg.version);
  same("body.version", BURN_MESSAGE_VERSION, msg.body.version);
  same("sourceDomain", expect.sourceDomain ?? CCTP.stellarDomain, msg.sourceDomain);
  same("destinationDomain", expect.destinationDomain, msg.destinationDomain);
  same("sender", stellarAddressToBytes32(expect.sender ?? CCTP.tokenMessengerMinter), msg.sender);
  same("recipient", recipientToBytes32(expect.recipient ?? BASE_SEPOLIA_TOKEN_MESSENGER_V2), msg.recipient);
  same("destinationCaller", recipientToBytes32(expect.destinationCaller ?? ZERO_BYTES32), msg.destinationCaller);
  same("minFinalityThreshold", expect.minFinalityThreshold ?? STANDARD_FINALITY_THRESHOLD, msg.minFinalityThreshold);
  same("body.burnToken", stellarAddressToBytes32(expect.burnToken ?? USDC.sac), msg.body.burnToken);
  same("body.mintRecipient", recipientToBytes32(expect.mintRecipient), msg.body.mintRecipient);
  same("body.hookData", (expect.hookData ?? "0x").toLowerCase(), msg.body.hookData);
  if (expect.amountStroops !== undefined) same("body.amount", expect.amountStroops, msg.body.amount * 10n);
  if (expect.maxFee !== undefined) same("body.maxFee", expect.maxFee, msg.body.maxFee * 10n);
  if (expect.messageSender !== undefined) same("body.messageSender", stellarAddressToBytes32(expect.messageSender), msg.body.messageSender);
  if (msg.body.feeExecuted > msg.body.maxFee) {
    problems.push({ field: "body.feeExecuted", expected: `<= ${msg.body.maxFee}`, actual: String(msg.body.feeExecuted) });
  }
  return { ok: problems.length === 0, problems };
}

/** One line per problem, for logs and bridge_transfers.last_error. */
export const formatProblems = (problems: MessageProblem[]): string =>
  problems.map((p) => `${p.field}: expected ${p.expected}, got ${p.actual}`).join("; ");
