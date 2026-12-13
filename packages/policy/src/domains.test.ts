import { describe, expect, it } from "vitest";
import { hostMatchesDomains } from "./domains";

describe("hostMatchesDomains", () => {
  const domains = ["pay.demo.example", "*.example.com"];

  it.each([
    ["pay.demo.example", true],
    ["PAY.demo.example", true],
    ["demo.example", false],
    ["evilpay.demo.example", false],
    ["x.pay.demo.example", false],
    ["a.example.com", true],
    ["a.b.example.com", true],
    ["example.com", false],
    ["evilexample.com", false],
    ["a.evilexample.com", false],
    [".example.com", false],
    ["a..example.com", false],
    ["example.com.evil.net", false],
  ])("%s → %s", (host, expected) => {
    expect(hostMatchesDomains(host, domains)).toBe(expected);
  });

  it("matches nothing with an empty list", () => {
    expect(hostMatchesDomains("pay.demo.example", [])).toBe(false);
  });
});
