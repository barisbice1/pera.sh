import { STELLAR_NETWORK } from "@pera/core/constants";
import {
  ContractIdSchema,
  EvmAddressSchema,
  GAddressSchema,
  IsoTimestampSchema,
  Sha256HexSchema,
  StroopsSchema,
  TOOLS,
} from "@pera/core/types";
import { z } from "zod";

/** Grants last 7 days by default and at most 30 (SOW D2.12). */
export const GRANT_DEFAULT_DAYS = 7;
export const GRANT_MAX_DAYS = 30;
export const DAY_MS = 24 * 60 * 60 * 1000;
export const GRANT_MAX_MS = GRANT_MAX_DAYS * DAY_MS;

const LIST_MAX = 50;
const sortedUnique = <T extends string>(xs: readonly T[]): T[] => [...new Set(xs)].sort();

export const ToolSchema = z.enum(TOOLS);

/**
 * Lower-case punycode host name. A leading `*.` allows subdomains only (never the bare apex).
 * IP literals, ports, paths, credentials and single-label names are rejected.
 */
export function normalizeDomain(input: string): string | null {
  const s = input.trim().toLowerCase();
  const wildcard = s.startsWith("*.");
  const host = wildcard ? s.slice(2) : s;
  if (!host || /[/:?#@\s\\[\]]/.test(host) || host.includes("*")) return null;
  let ascii: string;
  try {
    ascii = new URL(`https://${host}`).hostname;
  } catch {
    return null;
  }
  // At least two labels and an alphabetic TLD: rules out IPv4 literals and bare names like "localhost".
  if (!/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(ascii)) return null;
  return wildcard ? `*.${ascii}` : ascii;
}

export const DomainSchema = z.string().transform((s, ctx) => {
  const d = normalizeDomain(s);
  if (!d) {
    ctx.addIssue({ code: "custom", message: "expected a host name such as api.example.com or *.example.com" });
    return z.NEVER;
  }
  return d;
});

/** Asset contract id (SAC id for classic assets, incl. native XLM) → amount in stroops. */
const AmountMapSchema = z.record(ContractIdSchema, StroopsSchema);

const policyShape = {
  version: z.literal(1),
  /** D1.8a: tools that may run without asking; effective only inside an active grant. */
  autoTools: z.array(ToolSchema).max(TOOLS.length).transform(sortedUnique),
  /** D1.8b: per-call ceiling per asset (fees included for XLM). */
  perCall: AmountMapSchema,
  /** D1.8c: rolling 24-hour ceiling per asset. */
  daily: AmountMapSchema,
  /** D1.8d: contracts `write` may call. Empty = none. */
  writeContracts: z.array(ContractIdSchema).max(LIST_MAX).transform(sortedUnique),
  /** D1.8e: payees `pay` may pay (either list matching is enough). Empty = none. */
  payPayees: z.array(GAddressSchema).max(LIST_MAX).transform(sortedUnique),
  payDomains: z.array(DomainSchema).max(LIST_MAX).transform(sortedUnique),
  /**
   * D1.8g: the only EVM address bridge output may reach. Set exclusively from the owner's
   * SEP-53-signed registration (bridge_destinations); never from a policy PUT.
   */
  bridgeDestination: EvmAddressSchema.nullable(),
  // D1.8f (swap output only to the owner) is fixed in code and has no field on purpose.
};

const STROOPS_RE = /^(0|[1-9][0-9]{0,38})$/;

function checkCaps(p: { perCall: Record<string, string>; daily: Record<string, string> }, ctx: z.RefinementCtx): void {
  const per = Object.keys(p.perCall).sort();
  const day = Object.keys(p.daily).sort();
  if (per.length !== day.length || per.some((k, i) => k !== day[i])) {
    ctx.addIssue({ code: "custom", path: ["daily"], message: "perCall and daily must cap the same assets" });
    return;
  }
  for (const k of per) {
    const perCall = p.perCall[k]!;
    const daily = p.daily[k]!;
    // zod 4 still runs refinements after a value failed StroopsSchema; that issue is already reported.
    if (!STROOPS_RE.test(perCall) || !STROOPS_RE.test(daily)) continue;
    if (BigInt(daily) < BigInt(perCall)) {
      ctx.addIssue({ code: "custom", path: ["daily", k], message: "the daily cap is below the per-call cap" });
    }
  }
}

export const PolicySchema = z.strictObject(policyShape).superRefine(checkCaps);
export type Policy = z.output<typeof PolicySchema>;
export type PolicyInput = z.input<typeof PolicySchema>;

/**
 * The rule set the owner signs (D2.9). Its sha256(JCS) goes on chain as `pera.grant`; the JSON
 * itself is public at GET /v1/public/grants/:hash so anyone can recompute the hash.
 */
export const GrantRulesSchema = z
  .strictObject({
    ...policyShape,
    /** The owner's Stellar wallet (G…). */
    wallet: GAddressSchema,
    /** Privy key quorum id of pera's authorization key (the signer the owner adds). */
    signerId: z.string().min(1).max(128),
    network: z.literal(STELLAR_NETWORK),
    /** sha256 hex of the pat_ tokens of the assistants that may run without asking. */
    agentTokenHashes: z.array(Sha256HexSchema).min(1).max(20).transform(sortedUnique),
    createdAt: IsoTimestampSchema,
    /** D1.8h. */
    expiresAt: IsoTimestampSchema,
  })
  .superRefine((r, ctx) => {
    checkCaps(r, ctx);
    const created = Date.parse(r.createdAt);
    const expires = Date.parse(r.expiresAt);
    // Malformed timestamps are already reported by IsoTimestampSchema.
    if (Number.isNaN(created) || Number.isNaN(expires)) return;
    if (!(expires > created)) ctx.addIssue({ code: "custom", path: ["expiresAt"], message: "expiresAt must be after createdAt" });
    if (expires - created > GRANT_MAX_MS) ctx.addIssue({ code: "custom", path: ["expiresAt"], message: `a grant lasts at most ${GRANT_MAX_DAYS} days` });
  });
export type GrantRules = z.output<typeof GrantRulesSchema>;
export type GrantRulesInput = z.input<typeof GrantRulesSchema>;
