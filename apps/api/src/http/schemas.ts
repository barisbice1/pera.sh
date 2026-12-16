// Adapted from pera-wallet@09cf7f73:apps/api/src/schemas.ts
// Ported part: one module of zod request schemas plus a list the OpenAPI generator walks. Changed: every
// passkey, treasury, anchor and scope schema is gone; the bodies are the plan 6.1 surface and are strict.

/**
 * Request schemas of the dashboard REST surface (plan 6.1). Every /v1 route parses its params, query
 * and body with one of these, and DASHBOARD_ROUTES names them per route, so the OpenAPI document can be
 * generated from the same objects the routes run. Bodies are strict: an unknown field
 * is a 400, so a client never sets something the API would silently ignore (bridgeDestination above
 * all). Queries ignore parameters they do not know (cache busters and the like).
 */
import { EvmAddressSchema, VERDICTS } from "@pera/core/types";
import { APPROVAL_STATUSES, type ApprovalStatus } from "@pera/db";
import { GRANT_MAX_DAYS, PolicySchema } from "@pera/policy";
import { z } from "zod";

const ZERO_EVM_ADDRESS = `0x${"0".repeat(40)}`;
const DAY_SECONDS = 24 * 60 * 60;
/** GrantRulesSchema accepts at most 20 agent token hashes. */
export const GRANT_MAX_AGENTS = 20;
/** Agent tokens expire: after 90 days by default (the hackathon's default), or 1-365 days as the owner picks. */
export const AGENT_TOKEN_DEFAULT_DAYS = 90;
export const AGENT_TOKEN_MAX_DAYS = 365;

/** "" (an empty query parameter such as ?verdict=) means the parameter is absent. */
const optionalParam = <T extends z.ZodType>(schema: T) => z.preprocess((v) => (v === "" ? undefined : v), schema.optional());

// ── Shared pieces ─────────────────────────────────────────────────────────

/** Path ids: approvals, grants and agent tokens use UUIDs. A well-formed id nobody owns is a 404, never a 400. */
export const IdParams = z.object({
  id: z.string().regex(/^[A-Za-z0-9_-]{1,100}$/, { error: "expected an id (letters, digits, '-' or '_')" }),
});

/** The rules hash an owner recorded in pera.grant: 64 hex characters, lower-cased here. */
export const GrantHashParams = z.object({
  hash: z
    .string()
    .regex(/^[0-9a-fA-F]{64}$/, { error: "expected a sha256 rules hash: 64 hex characters" })
    .transform((s) => s.toLowerCase()),
});

/** A transaction envelope, base64 XDR. Owner transactions are a few hundred bytes. */
export const TxXdr = z.string().min(1).max(16_384);

/**
 * A 64-byte ed25519 signature: base64, 0x-hex (what Privy's signRawHash returns) or bare hex. Its
 * encoding is not judged here: it is verified against the owner's key, so anything that does not
 * verify, malformed or not, is one answer (400 bad_signature).
 */
export const Signature = z.string().min(1).max(200);

/** An EVM address for bridge output (D2.5): 0x + 40 hex, lower-cased, never the zero address. */
export const EvmAddress = EvmAddressSchema.refine((a) => a !== ZERO_EVM_ADDRESS, { error: "the zero address cannot receive bridged USDC" });

// ── Bodies ────────────────────────────────────────────────────────────────

/** POST /v1/owner-tx/submit: a pera-built owner transaction and the owner's signature over its testnet hash. */
export const OwnerTxSubmitBody = z.strictObject({ xdr: TxXdr, signature: Signature });

const { bridgeDestination: _bridgeDestinationComesFromTheRegistration, ...policyBodyShape } = PolicySchema.shape;

/**
 * PUT /v1/policy: every Policy field except bridgeDestination, which only a confirmed SEP-53
 * registration sets (plan 5.2, D1.8g). The parsed value is the full Policy with bridgeDestination null,
 * already through PolicySchema (normalised lists, the perCall/daily cap rules).
 */
export const PolicyBody = z
  .strictObject(policyBodyShape, {
    error: (issue) =>
      issue.code === "unrecognized_keys"
        ? issue.keys.includes("bridgeDestination")
          ? "bridgeDestination cannot be set here: it comes only from a confirmed registration (POST /v1/bridge-destination, then /confirm)"
          : `unknown field(s): ${issue.keys.join(", ")}`
        : undefined,
  })
  // Typed as PolicySchema's input so the pipe type-checks; the value is always null. The field schemas
  // run twice (here and in PolicySchema); their transforms (sorting, de-duplication, host normalisation) are idempotent.
  .transform((body) => ({ ...body, bridgeDestination: null as string | null }))
  .pipe(PolicySchema);

/** POST /v1/bridge-destination: the EVM address to register. */
export const BridgeDestinationBody = z.strictObject({ address: EvmAddress });

/** POST /v1/bridge-destination/confirm: the owner's SEP-53 signature of the message the API issued for this address. */
export const BridgeDestinationConfirmBody = z.strictObject({ address: EvmAddress, signature: Signature });

/** POST /v1/approvals/:id/signatures: one signature per outstanding signing request, in order. */
export const ApprovalSignaturesBody = z.strictObject({ signatures: z.array(Signature).min(1).max(16) });

/**
 * POST /v1/grants: days (1-30, default 7) or, where GRANT_MIN_SECONDS is set (local and test only),
 * seconds; and the agent tokens that may run without asking.
 */
export const GrantCreateBody = z
  .strictObject({
    days: z.number().int().min(1).max(GRANT_MAX_DAYS).optional(),
    seconds: z
      .number()
      .int()
      .min(1)
      .max(GRANT_MAX_DAYS * DAY_SECONDS)
      .optional(),
    agentTokenIds: z
      .array(IdParams.shape.id)
      .min(1, { error: "choose at least one assistant (agent token) the grant covers" })
      .max(GRANT_MAX_AGENTS)
      .transform((ids) => [...new Set(ids)]),
  })
  .refine((b) => b.days === undefined || b.seconds === undefined, { error: "send days or seconds, not both", path: ["seconds"] });

/** POST /v1/grants/:id/record: the grant transaction POST /v1/grants returned and the owner's signature over its hash. */
export const GrantRecordBody = z.strictObject({ xdr: TxXdr, signature: Signature });

/** POST /v1/agent-tokens. The name is shown in the dashboard and on grant screens. */
export const AgentTokenCreateBody = z.strictObject({
  name: z
    .string()
    .trim()
    .min(1)
    .max(100)
    .regex(/^[^\p{Cc}]+$/u, { error: "name: no control characters" }),
  expiresInDays: z.number().int().min(1).max(AGENT_TOKEN_MAX_DAYS).default(AGENT_TOKEN_DEFAULT_DAYS),
});

// ── Queries ───────────────────────────────────────────────────────────────

const APPROVAL_STATUS_SET: ReadonlySet<string> = new Set(APPROVAL_STATUSES);

/** One status, a comma-separated list, or the parameter repeated; [] (or absent) means every status. */
const ApprovalStatusList = z.union([z.string(), z.array(z.string())]).transform((value, ctx): ApprovalStatus[] => {
  const parts = (Array.isArray(value) ? value : [value])
    .flatMap((s) => s.split(","))
    .map((s) => s.trim())
    .filter(Boolean);
  const unknown = parts.filter((s) => !APPROVAL_STATUS_SET.has(s));
  if (unknown.length > 0) {
    ctx.addIssue({ code: "custom", message: `unknown status: ${unknown.join(", ")} (one of ${APPROVAL_STATUSES.join(", ")})` });
    return z.NEVER;
  }
  return [...new Set(parts)] as ApprovalStatus[];
});

/** GET /v1/approvals?status=pending,awaiting_signature */
export const ApprovalsQuery = z.object({ status: ApprovalStatusList.optional() });

/** GET /v1/operations?verdict=&cursor=&limit= (newest first; cursor from the previous page's nextCursor). */
export const OperationsQuery = z.object({
  verdict: optionalParam(z.enum(VERDICTS)),
  cursor: optionalParam(z.string().max(512)),
  limit: optionalParam(z.coerce.number().int().min(1).max(200)),
});

// ── Route list (OpenAPI) ──────────────────────────────────────────────────

export type RouteAuth = "dashboard" | "public";

export interface RouteSpec {
  method: "GET" | "POST" | "PUT" | "DELETE";
  /** Fastify path syntax (":id"). */
  path: string;
  /** dashboard: Bearer Privy identity token (pat_ tokens get 403). public: no authentication. */
  auth: RouteAuth;
  summary: string;
  params?: z.ZodType;
  query?: z.ZodType;
  body?: z.ZodType;
}

/**
 * The dashboard REST surface this module validates, in plan 6.1 order (events and /mcp live elsewhere).
 * A test checks that exactly these routes are registered.
 */
export const DASHBOARD_ROUTES: readonly RouteSpec[] = [
  { method: "POST", path: "/v1/me/bootstrap", auth: "dashboard", summary: "Record the owner's Privy Stellar wallet (idempotent; call on every login)" },
  { method: "GET", path: "/v1/me", auth: "dashboard", summary: "Wallet, balances, Privy signer list, wallets per chain, policy, grant, bridge destination" },
  { method: "POST", path: "/v1/wallet/fund", auth: "dashboard", summary: "Fund the wallet with Friendbot (testnet XLM)" },
  { method: "POST", path: "/v1/owner-tx/trustline", auth: "dashboard", summary: "Unsigned USDC trustline transaction for the owner to sign" },
  { method: "POST", path: "/v1/owner-tx/submit", auth: "dashboard", summary: "Submit a pera-built owner transaction (trustline, grant clear, kill) with the owner's signature", body: OwnerTxSubmitBody },
  { method: "GET", path: "/v1/policy", auth: "dashboard", summary: "The policy in force and its version" },
  { method: "PUT", path: "/v1/policy", auth: "dashboard", summary: "Store a new policy version (bridgeDestination excluded)", body: PolicyBody },
  { method: "POST", path: "/v1/bridge-destination", auth: "dashboard", summary: "Issue the pera: message that registers an EVM bridge destination", body: BridgeDestinationBody },
  { method: "POST", path: "/v1/bridge-destination/confirm", auth: "dashboard", summary: "Confirm the registration with the owner's SEP-53 signature", body: BridgeDestinationConfirmBody },
  { method: "GET", path: "/v1/approvals", auth: "dashboard", summary: "Approval cards, optionally by status", query: ApprovalsQuery },
  { method: "GET", path: "/v1/approvals/:id", auth: "dashboard", summary: "One approval card", params: IdParams },
  { method: "POST", path: "/v1/approvals/:id/prepare", auth: "dashboard", summary: "Rebuild what went stale and return the signing requests", params: IdParams },
  { method: "POST", path: "/v1/approvals/:id/signatures", auth: "dashboard", summary: "Owner signatures for the outstanding signing requests", params: IdParams, body: ApprovalSignaturesBody },
  { method: "POST", path: "/v1/approvals/:id/reject", auth: "dashboard", summary: "Reject the card", params: IdParams },
  { method: "POST", path: "/v1/grants", auth: "dashboard", summary: "Draft an auto grant and its unsigned pera.grant transaction", body: GrantCreateBody },
  { method: "POST", path: "/v1/grants/:id/record", auth: "dashboard", summary: "Submit the signed grant transaction (draft → recorded)", params: IdParams, body: GrantRecordBody },
  { method: "POST", path: "/v1/grants/:id/activate", auth: "dashboard", summary: "Check pera's signer and the on-chain record (recorded → active)", params: IdParams },
  { method: "POST", path: "/v1/grants/:id/kill", auth: "dashboard", summary: "Kill switch: end the grant now and return the kill transaction", params: IdParams },
  { method: "POST", path: "/v1/grants/:id/signer-removed", auth: "dashboard", summary: "The owner removed pera's signer in the browser", params: IdParams },
  { method: "POST", path: "/v1/grants/:id/signer-cleared", auth: "dashboard", summary: "Clean-up after expiry; returns the grant-clear transaction when pera.grant is still set", params: IdParams },
  { method: "GET", path: "/v1/grants/current", auth: "dashboard", summary: "The recorded or active grant, if any" },
  { method: "GET", path: "/v1/public/grants/:hash", auth: "public", summary: "The public rule JSON behind an on-chain grant hash", params: GrantHashParams },
  { method: "GET", path: "/v1/agent-tokens", auth: "dashboard", summary: "Every active agent token and the newest revoked or expired ones (never their hashes)" },
  { method: "POST", path: "/v1/agent-tokens", auth: "dashboard", summary: "Mint a pat_ token (shown once) with its connection commands; 409 past 50 active tokens", body: AgentTokenCreateBody },
  { method: "DELETE", path: "/v1/agent-tokens/:id", auth: "dashboard", summary: "Revoke an agent token", params: IdParams },
  { method: "GET", path: "/v1/operations", auth: "dashboard", summary: "History: every tool call, deny included, newest first", query: OperationsQuery },
];
