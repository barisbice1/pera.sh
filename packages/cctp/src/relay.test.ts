import { PeraError } from "@pera/core/errors";
import type { Hex } from "viem";
import { describe, expect, it, vi } from "vitest";
import { plainBurn } from "../fixtures/load";
import type { BaseMinter, MintResult } from "./evm";
import type { IrisMessage } from "./iris";
import { relayBurn } from "./relay";

const BURN = "af92872ddea9825007807b3efe0fd8d222b633b5a629d81a62f6fab49bf20b5a";
const RECIPIENT = "0x18762f1cb5871147ab83598956f695fa5dc4d03d";
const recorded = plainBurn().response.messages[0]!;
const MINT: Hex = `0x${"cd".repeat(32)}`;

const attested: IrisMessage = {
  status: "complete",
  message: recorded.message as Hex,
  attestation: recorded.attestation as Hex,
  eventNonce: recorded.eventNonce,
  cctpVersion: 2,
  delayReason: null,
  destinationMintTxHash: null,
};

const expectPera = { destinationDomain: 6, mintRecipient: RECIPIENT, amountStroops: 3_000_000n };

function setup(messages: IrisMessage[], minter: { used?: boolean; result?: MintResult | PeraError } = {}) {
  const iris = { messages: vi.fn(async () => messages) };
  const fake = {
    isNonceUsed: vi.fn(async () => minter.used ?? false),
    receiveMessage: vi.fn(async (): Promise<MintResult> => {
      if (minter.result instanceof PeraError) throw minter.result;
      return minter.result ?? { txHash: MINT, status: "success" };
    }),
  } satisfies Pick<BaseMinter, "isNonceUsed" | "receiveMessage">;
  return { iris, minter: fake, run: (expect = expectPera) => relayBurn({ iris, minter: fake, burnTxHash: BURN, expect }) };
}

const burnRecord = { nonce: recorded.eventNonce, message: recorded.message, attestation: recorded.attestation };

describe("relayBurn", () => {
  it("waits while Iris has nothing attested", async () => {
    expect(await setup([]).run()).toEqual({ status: "waiting", irisStatus: null });
    const pending = { ...attested, status: "pending_confirmations", message: null, attestation: null };
    const s = setup([pending]);
    expect(await s.run()).toEqual({ status: "waiting", irisStatus: "pending_confirmations" });
    expect(s.minter.isNonceUsed).not.toHaveBeenCalled();
  });

  it("mints a matching burn", async () => {
    const s = setup([attested]);
    expect(await s.run()).toEqual({ status: "minted", txHash: MINT, alreadyUsed: false, attested: burnRecord });
    expect(s.iris.messages).toHaveBeenCalledWith(27, BURN);
    expect(s.minter.receiveMessage).toHaveBeenCalledWith(recorded.message, recorded.attestation);
  });

  it("never sends a message that does not match the recorded burn", async () => {
    const s = setup([attested]);
    const out = await s.run({ ...expectPera, mintRecipient: "0x00000000000000000000000000000000000000aa" });
    expect(out).toMatchObject({ status: "rejected", attested: burnRecord });
    expect(out.status === "rejected" && out.problems.map((p) => p.field)).toEqual(["body.mintRecipient"]);
    expect(s.minter.isNonceUsed).not.toHaveBeenCalled();
    expect(s.minter.receiveMessage).not.toHaveBeenCalled();
  });

  it("rejects a burn transaction with more than one message", async () => {
    const out = await setup([attested, attested]).run();
    expect(out).toEqual({ status: "rejected", problems: [{ field: "messages", expected: "1", actual: "2" }], attested: null });
  });

  it("treats a used nonce as minted without sending", async () => {
    const s = setup([{ ...attested, destinationMintTxHash: MINT }], { used: true });
    expect(await s.run()).toEqual({ status: "minted", txHash: MINT, alreadyUsed: true, attested: burnRecord });
    expect(s.minter.receiveMessage).not.toHaveBeenCalled();
  });

  it("handles a mint that lands between the nonce read and the send", async () => {
    const s = setup([attested], { result: new PeraError("cctp_nonce_used", "used") });
    expect(await s.run()).toEqual({ status: "minted", txHash: null, alreadyUsed: true, attested: burnRecord });
  });

  it("passes on pending and reverted mints and other errors", async () => {
    expect(await setup([attested], { result: { txHash: MINT, status: "pending" } }).run()).toEqual({ status: "submitted", txHash: MINT, attested: burnRecord });
    expect(await setup([attested], { result: { txHash: MINT, status: "reverted" } }).run()).toEqual({ status: "reverted", txHash: MINT, attested: burnRecord });
    await expect(setup([attested], { result: new PeraError("base_rpc_error", "down") }).run()).rejects.toMatchObject({ code: "base_rpc_error" });
  });
});
