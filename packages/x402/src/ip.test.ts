import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { classifyIp, isBlockedIp, isIpLiteral, parseIpv6 } from "./ip";

describe("IPv4", () => {
  it.each([
    "0.0.0.0",
    "0.255.255.255",
    "10.0.0.1",
    "10.255.255.255",
    "100.64.0.0",
    "100.127.255.255",
    "127.0.0.1",
    "127.255.255.254",
    "169.254.169.254",
    "172.16.0.0",
    "172.31.255.255",
    "192.0.0.8",
    "192.0.2.1",
    "192.88.99.1",
    "192.168.1.1",
    "198.18.0.1",
    "198.19.255.255",
    "198.51.100.7",
    "203.0.113.9",
    "224.0.0.1",
    "239.255.255.250",
    "240.0.0.1",
    "255.255.255.255",
  ])("blocks %s", (ip) => {
    expect(isBlockedIp(ip)).toBe(true);
  });

  it.each(["8.8.8.8", "1.1.1.1", "93.184.216.34", "100.63.255.255", "100.128.0.0", "172.15.255.255", "172.32.0.0", "198.17.255.255", "198.20.0.0", "223.255.255.255", "11.0.0.0", "126.255.255.255", "128.0.0.0"])(
    "allows %s",
    (ip) => {
      expect(isBlockedIp(ip)).toBe(false);
    },
  );
});

describe("IPv6", () => {
  it.each([
    "::",
    "::1",
    "[::1]",
    "fe80::1",
    "fe80::1%eth0",
    "febf::1",
    "fc00::1",
    "fd12:3456::1",
    "ff02::1",
    "::ffff:10.0.0.1",
    "::ffff:a00:1",
    "::ffff:127.0.0.1",
    "::ffff:169.254.169.254",
    "::ffff:0.0.0.0",
    "64:ff9b::10.0.0.1",
    "64:ff9b::a00:1",
    "64:ff9b::7f00:1",
    "64:ff9b:1::1",
    "::a00:1",
    "100::1",
    "2001::1",
    "2001:0:4136:e378:8000:63bf:3fff:fdd2",
    "2001:db8::1",
    "2002:a00:1::1",
    "3fff::1",
  ])("blocks %s", (ip) => {
    expect(isBlockedIp(ip)).toBe(true);
  });

  it.each(["2606:4700:4700::1111", "2a00:1450:4001:80b::200e", "::ffff:8.8.8.8", "64:ff9b::8.8.8.8", "2400:cb00::1"])("allows %s", (ip) => {
    expect(isBlockedIp(ip)).toBe(false);
  });

  it("parses every spelling to the same value", () => {
    expect(parseIpv6("::ffff:10.0.0.1")).toBe(parseIpv6("0:0:0:0:0:ffff:a00:1"));
    expect(parseIpv6("2001:DB8::1")).toBe(parseIpv6("2001:db8:0:0:0:0:0:1"));
    expect(parseIpv6("1:2:3:4:5:6:7:8:9")).toBeNull();
    expect(parseIpv6("1::2::3")).toBeNull();
  });
});

describe("loopback opening (ALLOW_HTTP_PAY)", () => {
  it("opens only loopback", () => {
    for (const ip of ["127.0.0.1", "127.9.9.9", "::1", "::ffff:127.0.0.1"]) expect(classifyIp(ip, { allowLoopback: true }).blocked).toBe(false);
    for (const ip of ["10.0.0.1", "169.254.169.254", "fd00::1", "::ffff:192.168.0.1", "0.0.0.0", "::"]) expect(classifyIp(ip, { allowLoopback: true }).blocked).toBe(true);
  });
});

describe("classification", () => {
  it("blocks things that are not IP addresses", () => {
    expect(classifyIp("example.com")).toEqual({ blocked: true, reason: "not_an_ip" });
    expect(classifyIp("010.0.0.1")).toEqual({ blocked: true, reason: "not_an_ip" });
    expect(classifyIp("1.2.3.256")).toEqual({ blocked: true, reason: "not_an_ip" });
    expect(isIpLiteral("[::1]")).toBe(true);
    expect(isIpLiteral("pay.example")).toBe(false);
  });

  it("treats IPv4-mapped and NAT64 forms exactly like the IPv4 address", () => {
    const v4 = fc.tuple(fc.nat(255), fc.nat(255), fc.nat(255), fc.nat(255)).map((p) => p.join("."));
    fc.assert(
      fc.property(v4, (ip) => {
        const blocked = isBlockedIp(ip);
        expect(isBlockedIp(`::ffff:${ip}`)).toBe(blocked);
        expect(isBlockedIp(`64:ff9b::${ip}`)).toBe(blocked);
      }),
      { numRuns: 500 },
    );
  });

  it("blocks every address in the private ranges", () => {
    fc.assert(
      fc.property(fc.nat(255), fc.nat(255), fc.nat(255), (a, b, c) => {
        expect(isBlockedIp(`10.${a}.${b}.${c}`)).toBe(true);
        expect(isBlockedIp(`192.168.${b}.${c}`)).toBe(true);
        expect(isBlockedIp(`172.${16 + (a % 16)}.${b}.${c}`)).toBe(true);
        expect(isBlockedIp(`100.${64 + (a % 64)}.${b}.${c}`)).toBe(true);
      }),
      { numRuns: 300 },
    );
  });
});
