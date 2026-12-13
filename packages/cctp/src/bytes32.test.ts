import { CCTP, USDC } from "@pera/core/constants";
import { describe, expect, it } from "vitest";
import { plainBurn } from "../fixtures/load";
import { bytes32ToEvmAddress, evmAddressToBytes32, evmAddressToBytes32Hex, recipientToBytes32, stellarAddressToBytes32, toBytes32Hex } from "./bytes32";
import { parseCctpMessage } from "./message";

const LOWER = "0x18762f1cb5871147ab83598956f695fa5dc4d03d";
const CHECKSUMMED = "0x18762F1CB5871147ab83598956f695fa5Dc4d03D"; // EIP-55 of LOWER

describe("evmAddressToBytes32", () => {
  it("left-pads 20 bytes with 12 zero bytes", () => {
    const b = evmAddressToBytes32(LOWER);
    expect(b).toHaveLength(32);
    expect(Array.from(b.subarray(0, 12))).toEqual(new Array(12).fill(0));
    expect(evmAddressToBytes32Hex(LOWER)).toBe(`0x${"00".repeat(12)}${LOWER.slice(2)}`);
  });

  it("accepts a valid checksum and rejects a broken one", () => {
    expect(evmAddressToBytes32Hex(CHECKSUMMED)).toBe(evmAddressToBytes32Hex(LOWER));
    const broken = CHECKSUMMED.replace("F1CB", "f1CB");
    expect(() => evmAddressToBytes32(broken)).toThrow(expect.objectContaining({ code: "invalid_evm_address" }));
  });

  it("rejects anything that is not a 20-byte address", () => {
    for (const bad of ["", "0x", LOWER.slice(0, -2), `${LOWER}00`, LOWER.slice(2), "0xzz762f1cb5871147ab83598956f695fa5dc4d03d"]) {
      expect(() => evmAddressToBytes32(bad)).toThrow(expect.objectContaining({ code: "invalid_evm_address" }));
    }
  });
});

describe("bytes32 conversions", () => {
  it("round-trips an EVM address", () => {
    expect(bytes32ToEvmAddress(evmAddressToBytes32(CHECKSUMMED))).toBe(LOWER);
    expect(bytes32ToEvmAddress(evmAddressToBytes32Hex(LOWER))).toBe(LOWER);
  });

  it("returns null when the top 12 bytes are not zero", () => {
    expect(bytes32ToEvmAddress(`0x01${"00".repeat(11)}${LOWER.slice(2)}`)).toBeNull();
    expect(bytes32ToEvmAddress(stellarAddressToBytes32(USDC.sac))).toBeNull();
  });

  it("validates and lower-cases 32-byte values", () => {
    expect(toBytes32Hex(`0x${"AB".repeat(32)}`)).toBe(`0x${"ab".repeat(32)}`);
    expect(toBytes32Hex(new Uint8Array(32).fill(1))).toBe(`0x${"01".repeat(32)}`);
    expect(() => toBytes32Hex(`0x${"ab".repeat(31)}`)).toThrow(expect.objectContaining({ code: "invalid_bytes32" }));
    expect(() => toBytes32Hex(new Uint8Array(20))).toThrow(expect.objectContaining({ code: "invalid_bytes32" }));
  });

  it("takes a recipient as an address or as bytes32", () => {
    const b32 = evmAddressToBytes32Hex(LOWER);
    expect(recipientToBytes32(LOWER)).toBe(b32);
    expect(recipientToBytes32(b32.toUpperCase().replace("0X", "0x"))).toBe(b32);
  });
});

describe("stellarAddressToBytes32", () => {
  it("matches the bytes CCTP wrote into a real burn message", () => {
    const msg = parseCctpMessage(plainBurn().response.messages[0]!.message);
    expect(stellarAddressToBytes32(CCTP.tokenMessengerMinter)).toBe(msg.sender);
    expect(stellarAddressToBytes32(USDC.sac)).toBe(msg.body.burnToken);
    // The burn's source account (Horizon fixture) is the messageSender, as its ed25519 key.
    expect(stellarAddressToBytes32("GBZB3VBHN2EE4GMTOKM66Y25SJABONNVF6HLKSZGKMBTZNPXKS4CVU2S")).toBe(msg.body.messageSender);
  });

  it("rejects non-Stellar input", () => {
    expect(() => stellarAddressToBytes32(LOWER)).toThrow(expect.objectContaining({ code: "invalid_stellar_address" }));
  });
});
