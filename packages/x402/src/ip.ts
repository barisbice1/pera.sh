import { isIP } from "node:net";

/**
 * Address classification for the guarded fetch (plan 5.4 pay, SSRF). pay may only reach public
 * unicast addresses: private, loopback, link-local, CGNAT, multicast, reserved and documentation
 * ranges are blocked, including their IPv4-mapped and NAT64 IPv6 spellings.
 */
export type IpVerdict = { blocked: false } | { blocked: true; reason: string };

export interface IpCheckOptions {
  /** Opens 127.0.0.0/8 and ::1 (local and test only, ALLOW_HTTP_PAY). Other ranges stay blocked. */
  allowLoopback?: boolean;
}

const V4_BLOCKED: ReadonlyArray<readonly [string, number, string]> = [
  ["0.0.0.0", 8, "this_network"],
  ["10.0.0.0", 8, "private"],
  ["100.64.0.0", 10, "cgnat"],
  ["127.0.0.0", 8, "loopback"],
  ["169.254.0.0", 16, "link_local"],
  ["172.16.0.0", 12, "private"],
  ["192.0.0.0", 24, "ietf_reserved"],
  ["192.0.2.0", 24, "documentation"],
  ["192.88.99.0", 24, "relay_anycast"],
  ["192.168.0.0", 16, "private"],
  ["198.18.0.0", 15, "benchmarking"],
  ["198.51.100.0", 24, "documentation"],
  ["203.0.113.0", 24, "documentation"],
  ["224.0.0.0", 4, "multicast"],
  // 240/4 includes the limited broadcast address 255.255.255.255.
  ["240.0.0.0", 4, "reserved"],
];

/**
 * Strict canonical dotted quad (what URL and getaddrinfo produce) → 32-bit unsigned value. Leading
 * zeros are refused: URL reads "010" as octal, so a decimal reading here could disagree with it.
 */
export function parseIpv4(s: string): number | null {
  const parts = s.split(".");
  if (parts.length !== 4) return null;
  let v = 0;
  for (const p of parts) {
    if (!/^(0|[1-9][0-9]{0,2})$/.test(p)) return null;
    const n = Number(p);
    if (n > 255) return null;
    v = v * 256 + n;
  }
  return v;
}

/** IPv6 text (zone id allowed, embedded dotted IPv4 tail allowed) → 128-bit value. */
export function parseIpv6(input: string): bigint | null {
  let s = input;
  const zone = s.indexOf("%");
  if (zone >= 0) s = s.slice(0, zone);
  if (isIP(s) !== 6) return null;
  const lastColon = s.lastIndexOf(":");
  const tail = s.slice(lastColon + 1);
  if (tail.includes(".")) {
    const v4 = parseIpv4(tail);
    if (v4 === null) return null;
    s = `${s.slice(0, lastColon + 1)}${((v4 >>> 16) & 0xffff).toString(16)}:${(v4 & 0xffff).toString(16)}`;
  }
  const halves = s.split("::");
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(":") : [];
  const right = halves.length === 2 ? (halves[1] ? halves[1].split(":") : []) : null;
  let groups: string[];
  if (right === null) {
    groups = left;
  } else {
    const fill = 8 - left.length - right.length;
    if (fill < 1) return null;
    groups = [...left, ...Array<string>(fill).fill("0"), ...right];
  }
  if (groups.length !== 8) return null;
  let v = 0n;
  for (const g of groups) {
    if (!/^[0-9a-fA-F]{1,4}$/.test(g)) return null;
    v = (v << 16n) | BigInt(parseInt(g, 16));
  }
  return v;
}

const inV4 = (ip: number, base: string, len: number): boolean => {
  const b = parseIpv4(base)!;
  const shift = 32 - len;
  // >>> 0 keeps the comparison unsigned; len is never 0 here.
  return ip >>> shift === b >>> shift;
};

const v6 = (s: string): bigint => parseIpv6(s)!;
const inV6 = (ip: bigint, base: bigint, len: number): boolean => {
  const shift = BigInt(128 - len);
  return ip >> shift === base >> shift;
};

const V6 = {
  globalUnicast: v6("2000::"),
  ietfProtocol: v6("2001::"),
  documentation: v6("2001:db8::"),
  sixToFour: v6("2002::"),
  documentation2: v6("3fff::"),
  mapped: v6("::ffff:0:0"),
  nat64: v6("64:ff9b::"),
  loopback: 1n,
};

export function classifyIpv4(ip: number, opts: IpCheckOptions = {}): IpVerdict {
  for (const [base, len, reason] of V4_BLOCKED) {
    if (!inV4(ip, base, len)) continue;
    if (reason === "loopback" && opts.allowLoopback) return { blocked: false };
    return { blocked: true, reason };
  }
  return { blocked: false };
}

export function classifyIpv6(ip: bigint, opts: IpCheckOptions = {}): IpVerdict {
  if (ip === V6.loopback) return opts.allowLoopback ? { blocked: false } : { blocked: true, reason: "loopback" };
  // IPv4-mapped (::ffff:a.b.c.d) and well-known NAT64 (64:ff9b::a.b.c.d) reach the embedded IPv4 address.
  if (inV6(ip, V6.mapped, 96) || inV6(ip, V6.nat64, 96)) {
    const r = classifyIpv4(Number(ip & 0xffffffffn), opts);
    return r.blocked ? { blocked: true, reason: `embedded_ipv4_${r.reason}` } : r;
  }
  // Only global unicast (2000::/3) is reachable; this excludes ::, ::/96, fc00::/7 (ULA), fe80::/10,
  // ff00::/8 (multicast), 64:ff9b:1::/48 and 100::/64.
  if (!inV6(ip, V6.globalUnicast, 3)) return { blocked: true, reason: "not_global_unicast" };
  // 2001::/23 holds Teredo and other protocol assignments; 6to4 can embed any IPv4 address.
  if (inV6(ip, V6.ietfProtocol, 23)) return { blocked: true, reason: "ietf_reserved" };
  if (inV6(ip, V6.documentation, 32) || inV6(ip, V6.documentation2, 20)) return { blocked: true, reason: "documentation" };
  if (inV6(ip, V6.sixToFour, 16)) return { blocked: true, reason: "six_to_four" };
  return { blocked: false };
}

/** Classifies an IP literal; anything that is not a valid IPv4 or IPv6 address is blocked. */
export function classifyIp(address: string, opts: IpCheckOptions = {}): IpVerdict {
  const a = address.startsWith("[") && address.endsWith("]") ? address.slice(1, -1) : address;
  const v4 = parseIpv4(a);
  if (v4 !== null) return classifyIpv4(v4, opts);
  const v6Value = parseIpv6(a);
  if (v6Value !== null) return classifyIpv6(v6Value, opts);
  return { blocked: true, reason: "not_an_ip" };
}

export const isBlockedIp = (address: string, opts: IpCheckOptions = {}): boolean => classifyIp(address, opts).blocked;

/** True when `host` (brackets allowed) is an IP literal rather than a name. */
export const isIpLiteral = (host: string): boolean => {
  const h = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
  return parseIpv4(h) !== null || parseIpv6(h) !== null;
};
