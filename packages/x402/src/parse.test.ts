// Adapted from pera-wallet@09cf7f73:packages/x402-router/src/parse.test.ts
import { USDC, XLM_SAC } from "@pera/core";
import { Account, MuxedAccount } from "@stellar/stellar-sdk";
import { x402Client, x402HTTPClient } from "@x402/core/client";
import { encodePaymentRequiredHeader } from "@x402/core/http";
import type { PaymentRequired } from "@x402/core/types";
import { describe, expect, it } from "vitest";
import { FAKE_PAY_TO } from "../testing";
import { decodePaymentRequired, narrowTo, offerAmountUsdc, offersFrom, sameOffer, selectStellarOffer, toX402Offer } from "./parse";

const stellar = {
  scheme: "exact",
  network: "stellar:testnet" as const,
  asset: USDC.sac,
  amount: "100000",
  payTo: FAKE_PAY_TO,
  maxTimeoutSeconds: 60,
  extra: { areFeesSponsored: true },
};

const pr = {
  x402Version: 2,
  resource: { url: "https://rs.example/api/any/quote" },
  accepts: [
    { scheme: "exact", network: "eip155:84532", asset: "0x036CbD53842c5426634e7929541eC2318f3dCF7e", amount: "10000", payTo: "0xdef", maxTimeoutSeconds: 60, extra: { name: "USDC", version: "2" } },
    stellar,
    { scheme: "exact", network: "solana:devnet", asset: "x", amount: "1", payTo: "y", maxTimeoutSeconds: 60, extra: {} },
  ],
} as PaymentRequired;

const withStellar = (patch: Record<string, unknown>): PaymentRequired => ({ ...pr, accepts: [{ ...stellar, ...patch }] }) as PaymentRequired;

describe("402 parsing", () => {
  it("decodes the PAYMENT-REQUIRED header and keeps only exact stellar:testnet offers", () => {
    const header = Buffer.from(JSON.stringify(pr)).toString("base64");
    const http = new x402HTTPClient(new x402Client());
    const decoded = http.getPaymentRequiredResponse((n) => (n.toLowerCase() === "payment-required" ? header : null));
    const offers = offersFrom(decoded);
    expect(offers.map((o) => o.network)).toEqual(["stellar:testnet"]);
    expect(offers[0]!.amountUsdc).toBe("0.01");
    expect(offers[0]!.requirements).toBe(decoded.accepts[1]);
  });

  it("checks the envelope of the header", () => {
    const get = (v: string | null) => (n: string) => (n === "PAYMENT-REQUIRED" ? v : null);
    expect(decodePaymentRequired(get(null))).toMatchObject({ reason: "no_payment_required_header" });
    expect(decodePaymentRequired(get("not base64 !!"))).toMatchObject({ reason: "invalid_payment_required" });
    expect(decodePaymentRequired(get(Buffer.from('"just a string"').toString("base64")))).toMatchObject({ reason: "invalid_payment_required" });
    expect(decodePaymentRequired(get(encodePaymentRequiredHeader({ ...pr, accepts: "x" } as never)))).toMatchObject({ reason: "invalid_payment_required" });
    expect(decodePaymentRequired(get(encodePaymentRequiredHeader({ ...pr, x402Version: 1 })))).toMatchObject({ reason: "unsupported_version" });
    const ok = decodePaymentRequired(get(encodePaymentRequiredHeader(pr)));
    expect("paymentRequired" in ok && ok.paymentRequired.accepts).toHaveLength(3);
  });

  it("formats raw amounts", () => {
    expect(offerAmountUsdc({ network: "stellar:testnet", amount: "12345678" })).toBe("1.2345678");
    expect(offerAmountUsdc({ network: "stellar:testnet", amount: "1" })).toBe("0.0000001");
  });

  it("narrows a 402 to one requirement", () => {
    const n = narrowTo(pr, pr.accepts[1]!);
    expect(n.accepts).toEqual([stellar]);
    expect(n.resource).toBe(pr.resource);
  });
});

describe("selectStellarOffer", () => {
  it("picks the stellar offer behind a Base one", () => {
    const sel = selectStellarOffer(pr);
    expect(sel).toMatchObject({ offer: toX402Offer(stellar), amountUsdc: "0.01" });
  });

  it("takes the first payable offer in server order", () => {
    const sel = selectStellarOffer({ ...pr, accepts: [{ ...stellar, maxTimeoutSeconds: 600 }, { ...stellar, amount: "5" }, { ...stellar, amount: "6" }] } as PaymentRequired);
    expect("offer" in sel && sel.offer.amount).toBe("5");
  });

  it.each([
    [{ maxTimeoutSeconds: 86400 }, "maxTimeoutSeconds"],
    [{ maxTimeoutSeconds: 301 }, "maxTimeoutSeconds"],
    [{ maxTimeoutSeconds: 0 }, "maxTimeoutSeconds"],
    [{ maxTimeoutSeconds: 1.5 }, "maxTimeoutSeconds"],
    [{ asset: XLM_SAC }, "asset"],
    [{ amount: "0" }, "amount"],
    [{ amount: "-1" }, "amount"],
    [{ amount: "1.5" }, "amount"],
    [{ amount: "0100" }, "amount"],
    [{ amount: "1".repeat(39) }, "amount"],
    [{ payTo: "GABC" }, "payTo"],
    [{ payTo: new MuxedAccount(new Account(FAKE_PAY_TO, "0"), "7").accountId() }, "payTo"],
    [{ extra: { areFeesSponsored: false } }, "sponsor"],
    [{ extra: {} }, "sponsor"],
    [{ extra: null }, "sponsor"],
  ])("rejects %j", (patch, word) => {
    const sel = selectStellarOffer(withStellar(patch));
    expect(sel).toMatchObject({ reason: "unsupported_offer" });
    expect("detail" in sel && sel.detail).toContain(word);
  });

  it("accepts the 300 second bound and a C payee", () => {
    expect("offer" in selectStellarOffer(withStellar({ maxTimeoutSeconds: 300 }))).toBe(true);
    expect("offer" in selectStellarOffer(withStellar({ payTo: USDC.sac }))).toBe(true);
  });

  it("explains why nothing can be paid", () => {
    expect(selectStellarOffer({ ...pr, accepts: [] })).toMatchObject({ reason: "no_offers" });
    expect(selectStellarOffer({ ...pr, accepts: [pr.accepts[0]!] })).toMatchObject({ reason: "no_stellar_offer" });
    expect(selectStellarOffer({ ...pr, x402Version: 1 })).toMatchObject({ reason: "unsupported_version" });
    expect(selectStellarOffer({ ...pr, accepts: [{ ...stellar, scheme: "upto" }] } as PaymentRequired)).toMatchObject({ reason: "no_stellar_offer" });
    expect(selectStellarOffer({ ...pr, accepts: [{ ...stellar, network: "stellar:pubnet" }] } as PaymentRequired)).toMatchObject({ reason: "no_stellar_offer" });
    expect(selectStellarOffer({ ...pr, accepts: [{ ...stellar, amount: 100000 }] } as never)).toMatchObject({ reason: "no_stellar_offer" });
  });

  it("compares offers field by field", () => {
    const a = toX402Offer(stellar);
    expect(sameOffer(a, { ...a })).toBe(true);
    for (const k of ["scheme", "network", "asset", "amount", "payTo"] as const) expect(sameOffer(a, { ...a, [k]: `${a[k]}x` })).toBe(false);
    expect(sameOffer(a, { ...a, maxTimeoutSeconds: 61 })).toBe(false);
  });
});
