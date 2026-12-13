import { Account, Keypair, Networks, Operation, TransactionBuilder } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import { extraPreconditions, txPreconditions } from "./preconditions";

const source = Keypair.random().publicKey();
type BuilderOptions = NonNullable<ConstructorParameters<typeof TransactionBuilder>[1]>;

function build(extra: Partial<BuilderOptions> = {}) {
  return new TransactionBuilder(new Account(source, "41"), {
    fee: "100",
    networkPassphrase: Networks.TESTNET,
    timebounds: { minTime: 0, maxTime: 2_000_000_000 },
    ...extra,
  })
    .addOperation(Operation.bumpSequence({ bumpTo: "99" }))
    .build();
}

describe("txPreconditions", () => {
  it("reports sequence and timebounds of a plain transaction and no extras", () => {
    const p = txPreconditions(build().toXdr());
    expect(p).toEqual({
      seqNum: "42",
      timeBounds: { minTime: "0", maxTime: "2000000000" },
      ledgerBounds: null,
      minSeqNum: null,
      minSeqAge: "0",
      minSeqLedgerGap: 0,
      extraSigners: 0,
    });
    expect(extraPreconditions(p)).toEqual([]);
  });

  it("sees a minSeqNum of 0, which the SDK getter hides", () => {
    const tx = build({ minAccountSequence: "0" });
    expect(tx.minAccountSequence).toBeUndefined(); // the SDK quirk this module exists for
    const p = txPreconditions(tx.toXdr());
    expect(p.minSeqNum).toBe("0");
    expect(extraPreconditions(p)).toEqual(["minSeqNum"]);
    expect(txPreconditions(build({ minAccountSequence: "7" })).minSeqNum).toBe("7");
  });

  it("reports every other v2 precondition", () => {
    const p = txPreconditions(
      build({
        ledgerbounds: { minLedger: 5, maxLedger: 10 },
        minAccountSequenceAge: 60n,
        minAccountSequenceLedgerGap: 3,
        extraSigners: [Keypair.random().publicKey()],
      }),
    );
    expect(p.ledgerBounds).toEqual({ minLedger: 5, maxLedger: 10 });
    expect(p.minSeqAge).toBe("60");
    expect(p.minSeqLedgerGap).toBe(3);
    expect(p.extraSigners).toBe(1);
    expect(extraPreconditions(p)).toEqual(["ledgerBounds", "minSeqAge", "minSeqLedgerGap", "extraSigners"]);
  });

  it("reads the inner transaction of a fee bump", () => {
    const inner = build({ minAccountSequence: "0" });
    const feeBump = TransactionBuilder.buildFeeBumpTransaction(Keypair.random().publicKey(), "200", inner, Networks.TESTNET);
    const p = txPreconditions(feeBump);
    expect(p.seqNum).toBe("42");
    expect(p.minSeqNum).toBe("0");
  });
});
