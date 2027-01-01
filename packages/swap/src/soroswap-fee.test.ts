import { NETWORK_PASSPHRASE } from "@pera/core";
import { Keypair, TransactionBuilder, type Transaction, xdr } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import { aggregatorSwap, routerSwap } from "../fixtures/load";
import { capInclusionFee, SOROSWAP_MAX_INCLUSION_FEE } from "./soroswap-fee";
import { validateSoroswapXdr } from "./validate-soroswap";

const parse = (txXdr: string) => TransactionBuilder.fromXDR(txXdr, NETWORK_PASSPHRASE) as Transaction;
const resourceFee = (txXdr: string): bigint => {
  const ext = parse(txXdr).tx.ext;
  if (ext.type !== "sorobanData") throw new Error("expected Soroban data");
  return ext.sorobanData.resourceFee;
};
/** The same transaction with another total fee, as Soroswap writes one in a busy hour. */
function withFee(txXdr: string, fee: bigint): string {
  const envelope = xdr.TransactionEnvelope.fromXDR(txXdr, "base64");
  if (envelope.type !== "envelopeTypeTx") throw new Error("expected a v1 envelope");
  const { sourceAccount, seqNum, cond, memo, operations, ext } = envelope.v1.tx;
  const tx = new xdr.Transaction({ sourceAccount, fee: Number(fee), seqNum, cond, memo, operations, ext });
  return xdr.TransactionEnvelope.envelopeTypeTx(new xdr.TransactionV1Envelope({ tx, signatures: [] })).toXDR("base64");
}

describe("capInclusionFee", () => {
  it.each([
    ["router", routerSwap()],
    ["aggregator", aggregatorSwap()],
  ])("lowers a high bid on a %s swap and changes nothing else", (_, swap) => {
    const fee = resourceFee(swap.xdr);
    const greedy = withFee(swap.xdr, fee + 1_000_000n);
    const capped = capInclusionFee(greedy);
    expect(BigInt(parse(capped).fee)).toBe(fee + SOROSWAP_MAX_INCLUSION_FEE);
    expect(resourceFee(capped)).toBe(fee);
    // Put the old fee back and the bytes are the ones Soroswap built.
    expect(withFee(capped, fee + 1_000_000n)).toBe(greedy);
  });

  it("leaves a modest bid alone, and never raises one", () => {
    const { xdr: built } = routerSwap();
    const fee = resourceFee(built);
    for (const bid of [100n, SOROSWAP_MAX_INCLUSION_FEE]) {
      const modest = withFee(built, fee + bid);
      expect(capInclusionFee(modest)).toBe(modest);
    }
  });

  it("still passes the validator, which hashes the capped bytes", () => {
    const router = routerSwap();
    const capped = capInclusionFee(withFee(router.xdr, resourceFee(router.xdr) + 1_000_000n));
    const check = validateSoroswapXdr(capped, { owner: router.owner, routerId: router.contract, aggregatorId: aggregatorSwap().contract });
    expect(check).toMatchObject({ ok: true, hashHex: Buffer.from(parse(capped).hash()).toString("hex") });
  });

  it("does not touch a signed transaction or text that is no transaction", () => {
    const tx = parse(withFee(routerSwap().xdr, resourceFee(routerSwap().xdr) + 1_000_000n));
    tx.sign(Keypair.random());
    const signed = tx.toXDR();
    expect(capInclusionFee(signed)).toBe(signed);
    expect(capInclusionFee("not an envelope")).toBe("not an envelope");
  });
});
