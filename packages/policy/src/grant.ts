import { STELLAR_NETWORK } from "@pera/core/constants";
import { PeraError } from "@pera/core/errors";
import { canonicalize, sha256Hex } from "./hash";
import { GrantRulesSchema, type GrantRules, type Policy } from "./schema";

export interface BuildGrantRulesInput {
  /** The current policy; only its policy fields are copied. */
  policy: Policy;
  /** The owner's G… address. */
  wallet: string;
  /** Privy key quorum id of pera's authorization key. */
  signerId: string;
  /** sha256 hex of the pat_ tokens that may run without asking. */
  agentTokenHashes: readonly string[];
  createdAt: Date;
  expiresAt: Date;
}

function isoTimestamp(d: Date): string | null {
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

/**
 * The rule set the owner signs (D2.9): the policy fields plus wallet, signer, network, agents and
 * validity window, normalised by GrantRulesSchema (sorted unique lists, ISO timestamps), so the
 * result is exactly what grantRulesHash() covers. Throws PeraError("grant_rules_invalid").
 */
export function buildGrantRules(input: BuildGrantRulesInput): GrantRules {
  const { policy } = input;
  const parsed = GrantRulesSchema.safeParse({
    version: policy.version,
    autoTools: policy.autoTools,
    perCall: policy.perCall,
    daily: policy.daily,
    writeContracts: policy.writeContracts,
    payPayees: policy.payPayees,
    payDomains: policy.payDomains,
    bridgeDestination: policy.bridgeDestination,
    wallet: input.wallet,
    signerId: input.signerId,
    network: STELLAR_NETWORK,
    agentTokenHashes: [...input.agentTokenHashes],
    createdAt: isoTimestamp(input.createdAt),
    expiresAt: isoTimestamp(input.expiresAt),
  });
  if (!parsed.success) {
    // Issue texts carry paths and constraints only, never the token hashes themselves.
    const issues = parsed.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`);
    throw new PeraError("grant_rules_invalid", `invalid grant rules: ${issues.join("; ")}`, { details: { issues } });
  }
  return parsed.data;
}

export type GrantRulesRejection =
  | "invalid_expected_hash"
  | "invalid_json"
  | "not_canonicalizable"
  | "hash_mismatch"
  | "invalid_rules"
  | "not_normalized";

export type GrantRulesVerification =
  | { ok: true; rules: GrantRules; hash: string }
  | { ok: false; reason: GrantRulesRejection; detail?: string };

/**
 * Checks a published grant rule set against the hash found on chain (dashboard and expiry cleanup,
 * plan 5.6). `json` is the parsed JSON value or its JSON text. The hash is computed over the input
 * exactly as given (never normalised first); the input must then parse as GrantRules and already be
 * in normalised form, so the returned rules hash to the same value.
 */
export function verifyGrantRules(json: unknown, expectedHashHex: string): GrantRulesVerification {
  if (typeof expectedHashHex !== "string" || !/^[0-9a-fA-F]{64}$/.test(expectedHashHex)) {
    return { ok: false, reason: "invalid_expected_hash" };
  }
  const expected = expectedHashHex.toLowerCase();

  let value: unknown = json;
  if (typeof json === "string") {
    try {
      value = JSON.parse(json) as unknown;
    } catch {
      return { ok: false, reason: "invalid_json" };
    }
  }

  let canonical: string;
  try {
    canonical = canonicalize(value);
  } catch (e) {
    return { ok: false, reason: "not_canonicalizable", detail: e instanceof Error ? e.message : undefined };
  }
  const hash = sha256Hex(canonical);
  if (hash !== expected) return { ok: false, reason: "hash_mismatch" };

  const parsed = GrantRulesSchema.safeParse(value);
  if (!parsed.success) {
    return { ok: false, reason: "invalid_rules", detail: parsed.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ") };
  }
  // The schema sorts lists and lower-cases addresses; signed JSON that it would rewrite is refused.
  if (canonicalize(parsed.data) !== canonical) return { ok: false, reason: "not_normalized" };
  return { ok: true, rules: parsed.data, hash };
}
