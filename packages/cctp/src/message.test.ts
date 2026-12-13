import { describe, expect, it } from "vitest";
import { forwardedBurn, plainBurn } from "../fixtures/load";
import { bytes32ToEvmAddress, evmAddressToBytes32Hex } from "./bytes32";
import { BASE_SEPOLIA_TOKEN_MESSENGER_V2, ZERO_BYTES32 } from "./constants";
import { checkMessage, formatProblems, MINT_RECIPIENT_RANGE, parseCctpMessage, type CctpMessage } from "./message";

const OWNER = "GBZB3VBHN2EE4GMTOKM66Y25SJABONNVF6HLKSZGKMBTZNPXKS4CVU2S";
const RECIPIENT = "0x18762f1cb5871147ab83598956f695fa5dc4d03d";

const plain = plainBurn().response.messages[0]!;
const forwarded = forwardedBurn().response.messages[0]!;

describe("parseCctpMessage", () => {
  it("parses a real Stellar testnet → Base Sepolia burn message", () => {
    const msg = parseCctpMessage(plain.message);
    const d = plain.decodedMessage;
    expect(msg.version).toBe(1);
    expect(msg.sourceDomain).toBe(27);
    expect(msg.destinationDomain).toBe(6);
    expect(String(msg.sourceDomain)).toBe(d.sourceDomain);
    expect(String(msg.destinationDomain)).toBe(d.destinationDomain);
    expect(msg.nonce).toBe(plain.eventNonce);
    expect(msg.nonce).toBe(d.nonce);
    expect(msg.recipient).toBe(evmAddressToBytes32Hex(BASE_SEPOLIA_TOKEN_MESSENGER_V2));
    expect(bytes32ToEvmAddress(msg.recipient)).toBe(d.recipient);
    expect(msg.destinationCaller).toBe(d.destinationCaller);
    expect(msg.destinationCaller).toBe(ZERO_BYTES32);
    expect(String(msg.minFinalityThreshold)).toBe(d.minFinalityThreshold);
    expect(String(msg.finalityThresholdExecuted)).toBe(d.finalityThresholdExecuted);

    const b = d.decodedMessageBody;
    expect(msg.body.version).toBe(1);
    expect(bytes32ToEvmAddress(msg.body.mintRecipient)).toBe(b.mintRecipient);
    expect(bytes32ToEvmAddress(msg.body.mintRecipient)).toBe(RECIPIENT);
    expect(msg.body.amount).toBe(BigInt(b.amount));
    expect(msg.body.amount).toBe(300_000n); // 0.3 USDC in 6 decimals; 3 000 000 stroops were burned
    expect(msg.body.maxFee).toBe(BigInt(b.maxFee));
    expect(msg.body.feeExecuted).toBe(BigInt(b.feeExecuted));
    expect(msg.body.expirationBlock).toBe(BigInt(b.expirationBlock));
    expect(msg.body.hookData).toBe("0x");
  });

  it("reads the hook data and fees of a forwarded burn", () => {
    const msg = parseCctpMessage(forwarded.message);
    const b = forwarded.decodedMessage.decodedMessageBody;
    expect(msg.body.maxFee).toBe(52_294n);
    expect(msg.body.maxFee).toBe(BigInt(b.maxFee));
    expect(msg.body.feeExecuted).toBe(BigInt(b.feeExecuted));
    expect(msg.body.hookData).toBe(b.hookData);
    expect(Buffer.from(msg.body.hookData.slice(2), "hex").subarray(0, 12).toString()).toBe("cctp-forward");
  });

  it("finds the mint recipient at bytes 184-216 of the raw message", () => {
    expect(MINT_RECIPIENT_RANGE).toEqual([184, 216]);
    const raw = Buffer.from(plain.message.slice(2), "hex");
    expect(`0x${raw.subarray(184, 216).toString("hex")}`).toBe(parseCctpMessage(plain.message).body.mintRecipient);
  });

  it("rejects malformed input", () => {
    for (const bad of ["", "0x", "0x0", plain.message.slice(2), `${plain.message}z0`, plain.message.slice(0, 2 + 2 * 375)]) {
      expect(() => parseCctpMessage(bad)).toThrow(expect.objectContaining({ code: "cctp_message_malformed" }));
    }
  });
});

describe("checkMessage", () => {
  const msg = parseCctpMessage(plain.message);
  const expectPera = { destinationDomain: 6, mintRecipient: RECIPIENT, amountStroops: 3_000_000n, messageSender: OWNER, maxFee: 0n };

  it("accepts the burn it was built from", () => {
    expect(checkMessage(msg, expectPera)).toEqual({ ok: true, problems: [] });
    expect(checkMessage(msg, { destinationDomain: 6, mintRecipient: evmAddressToBytes32Hex(RECIPIENT) }).ok).toBe(true);
    expect(checkMessage(msg, { destinationDomain: 6, mintRecipient: "0x18762F1CB5871147ab83598956f695fa5Dc4d03D" }).ok).toBe(true);
  });

  it("reports every mismatch with the field, expected and actual value", () => {
    const res = checkMessage(msg, {
      destinationDomain: 0,
      mintRecipient: "0x00000000000000000000000000000000000000aa",
      amountStroops: 3_000_010n,
      messageSender: "GAM7ZOID2YK4SVLN4LNOBWCKLXAXRIXPQMBCKGRA3C37EHQ3NFX7I4CO",
      maxFee: 10n,
    });
    expect(res.ok).toBe(false);
    expect(res.problems.map((p) => p.field)).toEqual(["destinationDomain", "body.mintRecipient", "body.amount", "body.maxFee", "body.messageSender"]);
    expect(res.problems[0]).toEqual({ field: "destinationDomain", expected: "0", actual: "6" });
    expect(formatProblems(res.problems)).toContain("destinationDomain: expected 0, got 6");
  });

  it("holds every burn to pera's fixed shape by default", () => {
    // The forwarded burn carries hook data; pera's burns never do.
    const fwd = parseCctpMessage(forwarded.message);
    const res = checkMessage(fwd, { destinationDomain: 6, mintRecipient: RECIPIENT });
    expect(res.problems.map((p) => p.field)).toEqual(["body.hookData"]);

    const tampered: CctpMessage = {
      ...msg,
      version: 2,
      sourceDomain: 0,
      sender: ZERO_BYTES32,
      recipient: ZERO_BYTES32,
      destinationCaller: evmAddressToBytes32Hex(RECIPIENT),
      minFinalityThreshold: 1000,
      body: { ...msg.body, version: 0, burnToken: ZERO_BYTES32, feeExecuted: 1n },
    };
    expect(checkMessage(tampered, { destinationDomain: 6, mintRecipient: RECIPIENT }).problems.map((p) => p.field)).toEqual([
      "version",
      "body.version",
      "sourceDomain",
      "sender",
      "recipient",
      "destinationCaller",
      "minFinalityThreshold",
      "body.burnToken",
      "body.feeExecuted",
    ]);
  });
});
