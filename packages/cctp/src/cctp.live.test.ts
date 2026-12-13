import { CCTP } from "@pera/core/constants";
import { toAccount } from "viem/accounts";
import { describe, expect, it } from "vitest";
import { plainBurn } from "../fixtures/load";
import { planBurn } from "./burn";
import { createBaseMinter } from "./evm";
import { createIrisClient, isAttested, minimumFeeBps } from "./iris";
import { checkMessage, parseCctpMessage } from "./message";

const iris = createIrisClient();
const recorded = plainBurn();
const BURN = recorded.response.sourceTxHash;

describe("Iris sandbox (live)", () => {
  it("prices Stellar testnet → Base Sepolia burns", async () => {
    const fees = await iris.fees(CCTP.stellarDomain, CCTP.baseSepoliaDomain);
    const bps = minimumFeeBps(fees);
    console.info(`Iris fees 27→6: ${JSON.stringify(fees)}`);
    expect(bps).toBeGreaterThanOrEqual(0);
    expect(planBurn({ amount: 10_000_000n, minimumFeeBps: bps, mintRecipient: "0x18762f1cb5871147ab83598956f695fa5dc4d03d" }).amount).toBe(10_000_000n);
  });

  it("still serves the recorded burn message", async () => {
    const [m] = await iris.messages(CCTP.stellarDomain, BURN);
    expect(m && isAttested(m)).toBe(true);
    expect(m?.message).toBe(recorded.response.messages[0]?.message);
    const msg = parseCctpMessage(m!.message!);
    expect(checkMessage(msg, { destinationDomain: 6, mintRecipient: "0x18762f1cb5871147ab83598956f695fa5dc4d03d", amountStroops: 3_000_000n }).ok).toBe(true);
  });
});

describe("Base Sepolia MessageTransmitterV2 (live, read-only)", () => {
  it("reports the recorded burn's nonce as used (it was minted)", async () => {
    // Read-only: an address-only account that refuses to sign.
    const refuse = async (): Promise<never> => {
      throw new Error("read-only test account");
    };
    const account = toAccount({ address: "0x000000000000000000000000000000000000dEaD", signMessage: refuse, signTransaction: refuse, signTypedData: refuse });
    const minter = createBaseMinter({ account, rpcUrl: process.env.BASE_SEPOLIA_RPC_URL || "https://sepolia.base.org" });
    expect(await minter.isNonceUsed(recorded.response.messages[0]!.eventNonce as `0x${string}`)).toBe(true);
    expect(await minter.isNonceUsed(`0x${"00".repeat(31)}01`)).toBe(false);
  });
});
