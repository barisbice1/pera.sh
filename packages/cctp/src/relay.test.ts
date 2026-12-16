import { PeraError } from "@pera/core/errors";
import type { Hex } from "viem";
import { describe, expect, it, vi } from "vitest";
import { plainBurn } from "../fixtures/load";
import type { BaseMinter, MintResult, MintTxStatus } from "./evm";
import type { IrisMessage } from "./iris";
import type { MessageExpectations } from "./message";
import { relayBurn, savedBurn, successfulMint, type SavedAttestation } from "./relay";

const BURN = "af92872ddea9825007807b3efe0fd8d222b633b5a629d81a62f6fab49bf20b5a";
const RECIPIENT = "0x18762f1cb5871147ab83598956f695fa5dc4d03d";
const recorded = plainBurn().response.messages[0]!;
const MINT: Hex = `0x${"cd".repeat(32)}`;
const IRIS_MINT: Hex = `0x${"ee".repeat(32)}`;
const S0: Hex = `0x${"0f".repeat(32)}`;
const S1: Hex = `0x${"a1".repeat(32)}`;
const S2: Hex = `0x${"b2".repeat(32)}`;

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
const saved: SavedAttestation = { message: recorded.message, attestation: recorded.attestation };

interface FakeMinter {
  /** usedNonces reads in order (the last one repeats), or an error. */
  used?: boolean | boolean[] | Error;
  result?: MintResult | PeraError;
  /** transactionStatus per hash (default "unknown"). */
  statuses?: Record<string, MintTxStatus | Error>;
}

function setup(messages: IrisMessage[] | Error, minter: FakeMinter = {}) {
  const iris = {
    messages: vi.fn(async () => {
      if (messages instanceof Error) throw messages;
      return messages;
    }),
  };
  const reads = Array.isArray(minter.used) ? [...minter.used] : null;
  const fake = {
    isNonceUsed: vi.fn(async (): Promise<boolean> => {
      if (minter.used instanceof Error) throw minter.used;
      if (reads) return (reads.length > 1 ? reads.shift() : reads[0]) ?? false;
      return minter.used === true;
    }),
    receiveMessage: vi.fn(async (_message: Hex, _attestation: Hex, onBroadcast?: (txHash: Hex) => void | Promise<void>): Promise<MintResult> => {
      if (minter.result instanceof PeraError) throw minter.result;
      const result = minter.result ?? { txHash: MINT, status: "success" };
      // Like createBaseMinter: the hash is handed over once the transaction is out, before its receipt.
      await onBroadcast?.(result.txHash);
      return result;
    }),
    transactionStatus: vi.fn(async (txHash: Hex): Promise<MintTxStatus> => {
      const s = minter.statuses?.[txHash] ?? "unknown";
      if (s instanceof Error) throw s;
      return s;
    }),
  } satisfies Pick<BaseMinter, "isNonceUsed" | "receiveMessage" | "transactionStatus">;
  const onAttested = vi.fn();
  const onSent = vi.fn();
  const run = (o: { expect?: MessageExpectations; saved?: SavedAttestation; sent?: Hex[] } = {}) =>
    relayBurn({ iris, minter: fake, burnTxHash: BURN, expect: o.expect ?? expectPera, saved: o.saved, sent: o.sent, onAttested, onSent });
  return { iris, minter: fake, onAttested, onSent, run };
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
    expect(s.minter.receiveMessage).toHaveBeenCalledWith(recorded.message, recorded.attestation, expect.any(Function));
    expect(s.onAttested).toHaveBeenCalledWith(burnRecord);
    expect(s.onSent).toHaveBeenCalledTimes(1);
    expect(s.onSent).toHaveBeenCalledWith(MINT);
  });

  it("hands onSent to receiveMessage as onBroadcast and awaits it before the receipt", async () => {
    const events: string[] = [];
    const minter = {
      isNonceUsed: vi.fn(async () => false),
      transactionStatus: vi.fn(async (): Promise<MintTxStatus> => "unknown"),
      receiveMessage: vi.fn(async (_m: Hex, _a: Hex, onBroadcast?: (txHash: Hex) => void | Promise<void>): Promise<MintResult> => {
        events.push("broadcast");
        await onBroadcast?.(S1);
        events.push("receipt wait");
        return { txHash: S1, status: "pending" };
      }),
    };
    const onSent = vi.fn(async (txHash: Hex) => {
      events.push(`onSent ${txHash}`);
      await new Promise((r) => setTimeout(r, 5));
      events.push("onSent done");
    });
    const out = await relayBurn({ iris: { messages: async () => [attested] }, minter, burnTxHash: BURN, expect: expectPera, onSent });
    // The outcome still carries the hash.
    expect(out).toEqual({ status: "submitted", txHash: S1, attested: burnRecord });
    expect(events).toEqual(["broadcast", `onSent ${S1}`, "onSent done", "receipt wait"]);
    expect(onSent).toHaveBeenCalledTimes(1);
  });

  it("still hands the hash to onSent when the minter does not call onBroadcast, and a throwing onSent does not fail the mint", async () => {
    const minter = {
      isNonceUsed: vi.fn(async () => false),
      transactionStatus: vi.fn(async (): Promise<MintTxStatus> => "unknown"),
      receiveMessage: vi.fn(async (): Promise<MintResult> => ({ txHash: MINT, status: "success" })),
    };
    const onSent = vi.fn(async () => {
      throw new Error("database is down");
    });
    const out = await relayBurn({ iris: { messages: async () => [attested] }, minter, burnTxHash: BURN, expect: expectPera, onSent });
    expect(out).toEqual({ status: "minted", txHash: MINT, alreadyUsed: false, attested: burnRecord });
    expect(onSent).toHaveBeenCalledTimes(1);
    expect(onSent).toHaveBeenCalledWith(MINT);
  });

  it("never sends a message that does not match the recorded burn", async () => {
    const s = setup([attested]);
    const out = await s.run({ expect: { ...expectPera, mintRecipient: "0x00000000000000000000000000000000000000aa" } });
    expect(out).toMatchObject({ status: "rejected", attested: burnRecord });
    expect(out.status === "rejected" && out.problems.map((p) => p.field)).toEqual(["body.mintRecipient"]);
    expect(s.minter.isNonceUsed).not.toHaveBeenCalled();
    expect(s.minter.receiveMessage).not.toHaveBeenCalled();
    expect(s.onAttested).not.toHaveBeenCalled();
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
    expect(s.onSent).not.toHaveBeenCalled();
  });

  it("passes on pending and reverted mints and other errors", async () => {
    const pending = setup([attested], { result: { txHash: MINT, status: "pending" } });
    expect(await pending.run()).toEqual({ status: "submitted", txHash: MINT, attested: burnRecord });
    expect(pending.onSent).toHaveBeenCalledWith(MINT);
    const reverted = setup([attested], { result: { txHash: MINT, status: "reverted" } });
    expect(await reverted.run()).toEqual({ status: "reverted", txHash: MINT, attested: burnRecord });
    expect(reverted.onSent).toHaveBeenCalledWith(MINT);
    expect(reverted.minter.isNonceUsed).toHaveBeenCalledTimes(2);
    const down = setup([attested], { result: new PeraError("base_rpc_error", "down") });
    await expect(down.run()).rejects.toMatchObject({ code: "base_rpc_error" });
    // What Iris attested is known to the caller before the step failed.
    expect(down.onAttested).toHaveBeenCalledWith(burnRecord);
  });

  it("takes a copy that reverts because the nonce was used meanwhile as minted", async () => {
    // usedNonces reads 0 before the send and 1 after it: another mint landed first.
    const s = setup([attested], { used: [false, true], result: { txHash: S2, status: "reverted" }, statuses: { [S2]: "reverted" } });
    expect(await s.run()).toEqual({ status: "minted", txHash: null, alreadyUsed: true, attested: burnRecord });
    expect(s.onSent).toHaveBeenCalledWith(S2);
    // An earlier send whose receipt is a success is the mint (the last one, S1, had left the pool).
    const earlier = setup([attested], { used: [false, true], result: { txHash: S2, status: "reverted" }, statuses: { [S0]: "success" } });
    expect(await earlier.run({ sent: [S0, S1] })).toMatchObject({ status: "minted", txHash: S0, alreadyUsed: true });
    expect(earlier.onSent).toHaveBeenCalledWith(S2);
  });

  describe("with mints already sent", () => {
    it("sends no copy while the last one is pending", async () => {
      const s = setup([attested], { statuses: { [S1]: "pending" } });
      expect(await s.run({ sent: [S1] })).toEqual({ status: "in_flight", txHash: S1, attested: burnRecord });
      expect(s.minter.receiveMessage).not.toHaveBeenCalled();
      expect(s.onSent).not.toHaveBeenCalled();
    });

    it("sends another copy once the last one reverted or left the pool", async () => {
      for (const status of ["reverted", "unknown"] as const) {
        const s = setup([attested], { statuses: { [S1]: status }, result: { txHash: S2, status: "success" } });
        expect(await s.run({ sent: [S1] })).toEqual({ status: "minted", txHash: S2, alreadyUsed: false, attested: burnRecord });
        expect(s.minter.transactionStatus).toHaveBeenCalledWith(S1);
      }
    });

    it("takes a successful last send as minted even when usedNonces lags behind", async () => {
      const s = setup([attested], { statuses: { [S1]: "success" } });
      expect(await s.run({ sent: [S1] })).toEqual({ status: "minted", txHash: S1, alreadyUsed: true, attested: burnRecord });
      expect(s.minter.receiveMessage).not.toHaveBeenCalled();
    });

    it("sends nothing when the last send's status cannot be read", async () => {
      const s = setup([attested], { statuses: { [S1]: new PeraError("base_rpc_error", "Base Sepolia receipt read failed: timeout") } });
      await expect(s.run({ sent: [S1] })).rejects.toMatchObject({ code: "base_rpc_error" });
      expect(s.minter.receiveMessage).not.toHaveBeenCalled();
      expect(s.onAttested).toHaveBeenCalledWith(burnRecord);
    });

    it("takes the hash of a used nonce only from Iris or a send whose receipt is a success", async () => {
      const s = setup([attested], { used: true, statuses: { [S1]: "reverted", [S2]: "pending" } });
      expect(await s.run({ sent: [S1, S2] })).toEqual({ status: "minted", txHash: null, alreadyUsed: true, attested: burnRecord });
      const ok = setup([attested], { used: true, statuses: { [S1]: "success", [S2]: "reverted" } });
      expect(await ok.run({ sent: [S1, S2] })).toMatchObject({ status: "minted", txHash: S1 });
      const iris = setup([{ ...attested, destinationMintTxHash: IRIS_MINT }], { used: true, statuses: { [S1]: "reverted" } });
      expect(await iris.run({ sent: [S1] })).toMatchObject({ status: "minted", txHash: IRIS_MINT });
    });
  });

  describe("with the attested message saved by an earlier step", () => {
    it("reads its nonce before Iris, so an Iris outage cannot hide a mint that landed", async () => {
      const s = setup(new PeraError("iris_unavailable", "Iris request failed: HTTP 503"), { used: true });
      expect(await s.run({ saved })).toEqual({ status: "minted", txHash: null, alreadyUsed: true, attested: burnRecord });
      expect(s.minter.isNonceUsed).toHaveBeenCalledWith(recorded.eventNonce);
      expect(s.onAttested).toHaveBeenCalledWith(burnRecord);
    });

    it("takes the mint hash from a successful send first, then from Iris", async () => {
      const mine = setup(new PeraError("iris_unavailable", "down"), { used: true, statuses: { [S1]: "success" } });
      expect(await mine.run({ saved, sent: [S1] })).toMatchObject({ status: "minted", txHash: S1, alreadyUsed: true });
      expect(mine.iris.messages).not.toHaveBeenCalled();
      const iris = setup([{ ...attested, destinationMintTxHash: IRIS_MINT }], { used: true, statuses: { [S1]: "reverted" } });
      expect(await iris.run({ saved, sent: [S1] })).toMatchObject({ status: "minted", txHash: IRIS_MINT });
      // A hash Iris reports for another message is not this mint.
      const other = { ...attested, message: `${recorded.message.slice(0, 26)}${"00".repeat(32)}${recorded.message.slice(90)}` as Hex, destinationMintTxHash: IRIS_MINT };
      expect(await setup([other], { used: true }).run({ saved })).toMatchObject({ status: "minted", txHash: null });
    });

    it("checks the last send before Iris and sends no copy while it is pending", async () => {
      const s = setup(new PeraError("iris_unavailable", "down"), { statuses: { [S1]: "pending" } });
      expect(await s.run({ saved, sent: [S1] })).toEqual({ status: "in_flight", txHash: S1, attested: burnRecord });
      expect(s.iris.messages).not.toHaveBeenCalled();
    });

    it("goes on through Iris while the nonce is unused, reading the last send once", async () => {
      const s = setup([attested], { statuses: { [S1]: "reverted" }, result: { txHash: S2, status: "success" } });
      expect(await s.run({ saved, sent: [S1] })).toEqual({ status: "minted", txHash: S2, alreadyUsed: false, attested: burnRecord });
      expect(s.minter.transactionStatus).toHaveBeenCalledTimes(1);
      expect(s.minter.isNonceUsed).toHaveBeenCalledTimes(2);
    });

    it("ignores a saved message that does not match the burn", async () => {
      const s = setup([attested], { used: true });
      const out = await s.run({ saved, expect: { ...expectPera, amountStroops: 2_000_000n } });
      expect(out).toMatchObject({ status: "rejected" });
      expect(s.minter.isNonceUsed).not.toHaveBeenCalled();
    });
  });
});

describe("savedBurn", () => {
  it("returns the saved burn only when it parses and matches", () => {
    expect(savedBurn(saved, expectPera)).toEqual(burnRecord);
    expect(savedBurn({ message: null, attestation: null }, expectPera)).toBeNull();
    expect(savedBurn({ message: "0x1234", attestation: recorded.attestation }, expectPera)).toBeNull();
    expect(savedBurn(saved, { ...expectPera, mintRecipient: "0x00000000000000000000000000000000000000aa" })).toBeNull();
    expect(savedBurn(null, expectPera)).toBeNull();
  });
});

describe("successfulMint", () => {
  it("returns the newest send whose receipt is a success, skipping reads that fail", async () => {
    const statuses: Record<string, MintTxStatus | Error> = { [S1]: "success", [S2]: new Error("timeout") };
    const minter = { transactionStatus: vi.fn(async (h: Hex) => { const s = statuses[h] ?? "unknown"; if (s instanceof Error) throw s; return s; }) };
    expect(await successfulMint(minter, [S1, S2])).toBe(S1);
    expect(minter.transactionStatus.mock.calls.map((c) => c[0])).toEqual([S2, S1]);
    expect(await successfulMint(minter, [])).toBeNull();
    statuses[S1] = "reverted";
    expect(await successfulMint(minter, [S1, S2])).toBeNull();
  });
});
