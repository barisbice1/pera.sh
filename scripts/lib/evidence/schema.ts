/**
 * The evidence manifest (plan 10, SOW §6.1): every testnet transaction and link that proves a SOW
 * item. evidence/evidence.json follows this schema and `pnpm evidence:verify` checks each entry.
 *
 * Transaction entries are discriminated by `mode`:
 * - ask: an MCP tool call the owner approved in the browser (approval_id, mcp_client, reason).
 * - auto: an MCP tool call signed inside an auto grant (grant_tx, rules_hash, expires_at and the
 *   public grant rules, inline or by URL, so the on-chain hash can be recomputed).
 * - owner: a transaction the owner signed outside the tools (USDC trustline, the grant record).
 * - spike: the Day-1 gate transaction signed by pera's additional signer.
 * - relayer: a Base Sepolia mint submitted by pera's relayer; it belongs to the bridge entry whose
 *   `bridge.mint` names it.
 * For a bridge entry, `hash` is the burn (deposit_for_burn).
 */
import { ContractIdSchema, EvmAddressSchema, GAddressSchema, IsoTimestampSchema, TOOLS, isContractId, isGAddress } from "@pera/core/types";
import { normalizeDomain } from "@pera/policy";
import { z } from "zod";

export const EVIDENCE_SCHEMA_VERSION = 1;

export const MODES = ["ask", "auto", "owner", "relayer", "spike"] as const;
export type EvidenceMode = (typeof MODES)[number];
export const NETWORKS = ["stellar:testnet", "base-sepolia"] as const;
export type EvidenceNetwork = (typeof NETWORKS)[number];
export const ROUTES = ["soroswap", "classic"] as const;
export const LINK_KINDS = ["demo", "report", "video", "d1_recording", "npm", "deletion_commit"] as const;
export type LinkKind = (typeof LINK_KINDS)[number];
/** The known gaps between the SOW and what Privy and Stellar allow (plan 2, G1-G6). */
export const DEVIATIONS = ["G1", "G2", "G3", "G4", "G5", "G6"] as const;
export type Deviation = (typeof DEVIATIONS)[number];

/** Operation types as Horizon names them (`type` of an operation record). */
export const HORIZON_OP_TYPES = [
  "create_account",
  "payment",
  "path_payment_strict_receive",
  "manage_sell_offer",
  "create_passive_sell_offer",
  "set_options",
  "change_trust",
  "allow_trust",
  "account_merge",
  "inflation",
  "manage_data",
  "bump_sequence",
  "manage_buy_offer",
  "path_payment_strict_send",
  "create_claimable_balance",
  "claim_claimable_balance",
  "begin_sponsoring_future_reserves",
  "end_sponsoring_future_reserves",
  "revoke_sponsorship",
  "clawback",
  "clawback_claimable_balance",
  "set_trust_line_flags",
  "liquidity_pool_deposit",
  "liquidity_pool_withdraw",
  "invoke_host_function",
  "extend_footprint_ttl",
  "restore_footprint",
] as const;

/** Anchors of docs/evidence.md's own headings; an entry with one of these ids would link to the section. */
export const RESERVED_IDS: readonly string[] = ["evidence", "coverage", "transactions", "links", "hackathon-hosts", "checks", "deviations-from-the-sow"];
// Ids become markdown anchors in docs/evidence.md, so they stay plain slugs.
const IdSchema = z
  .string()
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, { error: "expected a lower-case slug such as ask-pay" })
  .max(64)
  .refine((s) => !RESERVED_IDS.includes(s), { error: "this id is a heading anchor of docs/evidence.md" });
/** pera's operation and approval ids (randomUUID today). */
const RecordIdSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$/, { error: "expected an id such as a UUID" });
const StellarHashSchema = z
  .string()
  .regex(/^[0-9a-fA-F]{64}$/, { error: "expected a Stellar transaction hash (64 hex digits)" })
  .transform((s) => s.toLowerCase());
const BaseHashSchema = z
  .string()
  .regex(/^0x[0-9a-fA-F]{64}$/, { error: "expected a Base Sepolia transaction hash (0x + 64 hex digits)" })
  .transform((s) => s.toLowerCase());
const Sha256Schema = z
  .string()
  .regex(/^[0-9a-fA-F]{64}$/, { error: "expected a sha256 hex digest" })
  .transform((s) => s.toLowerCase());
const DateSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, { error: "expected a date such as 2026-12-21" })
  .refine((s) => !Number.isNaN(Date.parse(`${s}T00:00:00Z`)) && new Date(`${s}T00:00:00Z`).toISOString().startsWith(s), { error: "invalid date" });

export function isHttpsUrl(s: string): boolean {
  try {
    const u = new URL(s);
    return u.protocol === "https:" && u.hostname !== "" && u.username === "" && u.password === "";
  } catch {
    return false;
  }
}
const HttpsUrlSchema = z.string().max(2000).refine(isHttpsUrl, { error: "expected an https URL without credentials" });

// Free text is rendered escaped (markdown.ts); the limits only keep docs/evidence.md readable.
const TitleSchema = z.string().trim().min(1).max(120);
const SowSchema = z.string().trim().min(1).max(80);
const NoteSchema = z.string().max(500);
const DeviationsSchema = z.array(z.enum(DEVIATIONS)).max(DEVIATIONS.length);

/** Who received value: a G… account, a C… contract or, for a bridge burn, the EVM mint recipient. */
const RecipientSchema = z
  .string()
  .refine((s) => isGAddress(s) || isContractId(s) || /^0x[0-9a-fA-F]{40}$/.test(s), { error: "expected a G…, C… or 0x… address" })
  .transform((s) => (s.startsWith("0x") ? s.toLowerCase() : s));

/** What the transaction must contain, as Horizon reports it. */
export const ExpectSchema = z
  .strictObject({
    op: z.enum(HORIZON_OP_TYPES),
    /** invoke_host_function only, and required there: the contract called. */
    contract: ContractIdSchema.optional(),
    /** invoke_host_function only, and required there: the function called (a Soroban symbol). */
    function: z
      .string()
      .regex(/^[A-Za-z0-9_]{1,32}$/, { error: "expected a Soroban function name" })
      .optional(),
    /** An address the transaction credited. */
    recipient: RecipientSchema.optional(),
  })
  .superRefine((e, ctx) => {
    if (e.op !== "invoke_host_function") {
      if (e.contract !== undefined || e.function !== undefined) ctx.addIssue({ code: "custom", path: ["op"], message: "contract and function apply to invoke_host_function only" });
      return;
    }
    // Without them a call to any function of any contract would pass (plan 10: the expected contract).
    if (e.contract === undefined) ctx.addIssue({ code: "custom", path: ["contract"], message: "invoke_host_function needs the contract called" });
    if (e.function === undefined) ctx.addIssue({ code: "custom", path: ["function"], message: "invoke_host_function needs the function called" });
  });
export type Expect = z.output<typeof ExpectSchema>;

/** MCP clientInfo as pera records it (name clipped to 100, version to 50). */
const McpClientSchema = z.strictObject({ name: z.string().min(1).max(100), version: z.string().min(1).max(50).optional() });

export const BridgeSchema = z.strictObject({
  /** Iris messages URL of the burn: https://iris-api-sandbox.circle.com/v2/messages/27?transactionHash=<burn>. */
  iris: HttpsUrlSchema,
  /** The Base Sepolia mint; a relayer entry with this hash must be in the manifest. */
  mint: BaseHashSchema,
  /** The EVM address the owner registered in the dashboard. */
  evm_address: EvmAddressSchema,
  /** The registration: the pera: message the owner signed with SEP-53, and that signature (base64 or hex). */
  registration: z.strictObject({ message: z.string().min(1).max(2000), signature: z.string().min(1).max(200) }),
});
export type BridgeEvidence = z.output<typeof BridgeSchema>;

const common = {
  type: z.literal("tx"),
  id: IdSchema,
  title: TitleSchema,
  /** The SOW item(s) this proves, e.g. "D2.7, O6". */
  sow: SowSchema,
  explorer: HttpsUrlSchema,
  /** UTC date of the ledger (or block) that holds the transaction. */
  date: DateSchema,
  /** Gaps to name next to this entry, on top of the ones its kind always carries (coverage.ts). */
  deviations: DeviationsSchema.optional(),
  note: NoteSchema.optional(),
};

const stellar = {
  ...common,
  network: z.literal("stellar:testnet"),
  hash: StellarHashSchema,
  /** The owner's wallet (G…): the transaction source, or the payer of an x402 payment. */
  owner: GAddressSchema,
  expect: ExpectSchema,
};

const toolCall = {
  tool: z.enum(TOOLS),
  operation_id: RecordIdSchema,
  /** swap only. */
  route: z.enum(ROUTES).optional(),
  /** bridge only. */
  bridge: BridgeSchema.optional(),
};

type ToolFields = { tool: string; route?: unknown; bridge?: unknown; expect: { contract?: string } };
function toolExtras(e: ToolFields, ctx: z.RefinementCtx): void {
  if ((e.tool === "swap") !== (e.route !== undefined)) ctx.addIssue({ code: "custom", path: ["route"], message: "route is required for swap and only for swap" });
  if ((e.tool === "bridge") !== (e.bridge !== undefined)) ctx.addIssue({ code: "custom", path: ["bridge"], message: "bridge is required for bridge and only for bridge" });
  // The route check looks for the Soroswap call on this contract: a swap entrypoint's name fits any contract.
  if (e.route === "soroswap" && e.expect.contract === undefined) {
    ctx.addIssue({ code: "custom", path: ["expect", "contract"], message: "a Soroswap swap names the router or aggregator it called in expect.contract" });
  }
}

export const AskEntrySchema = z
  .strictObject({
    ...stellar,
    ...toolCall,
    mode: z.literal("ask"),
    approval_id: RecordIdSchema,
    mcp_client: McpClientSchema,
    /** The assistant's reason, as the approval card showed it. */
    reason: z.string().min(1).max(280),
  })
  .superRefine(toolExtras);

export const AutoEntrySchema = z
  .strictObject({
    ...stellar,
    ...toolCall,
    mode: z.literal("auto"),
    /** The owner's manage_data("pera.grant", sha256(JCS(rules))) transaction. */
    grant_tx: StellarHashSchema,
    rules_hash: Sha256Schema,
    expires_at: IsoTimestampSchema,
    /** The public grant rules exactly as published (GET /v1/public/grants/:hash returns them under `rules`). */
    grant_rules: z.record(z.string(), z.unknown()).optional(),
    grant_rules_url: HttpsUrlSchema.optional(),
  })
  .superRefine((e, ctx) => {
    toolExtras(e, ctx);
    if (e.grant_rules === undefined && e.grant_rules_url === undefined) {
      ctx.addIssue({ code: "custom", path: ["grant_rules"], message: "give the grant rules (grant_rules) or their public URL (grant_rules_url)" });
    }
  });

export const OwnerEntrySchema = z.strictObject({
  ...stellar,
  mode: z.literal("owner"),
  operation_id: RecordIdSchema.optional(),
  /** For the grant record: the value its manage_data("pera.grant") must write. */
  rules_hash: Sha256Schema.optional(),
});

export const SpikeEntrySchema = z.strictObject({
  ...stellar,
  mode: z.literal("spike"),
  operation_id: RecordIdSchema.optional(),
});

export const RelayerEntrySchema = z.strictObject({
  ...common,
  mode: z.literal("relayer"),
  tool: z.literal("bridge"),
  network: z.literal("base-sepolia"),
  hash: BaseHashSchema,
  /** The bridge operation the mint completes (the same id as its bridge entry). */
  operation_id: RecordIdSchema,
});

export const TxEntrySchema = z.discriminatedUnion("mode", [AskEntrySchema, AutoEntrySchema, OwnerEntrySchema, SpikeEntrySchema, RelayerEntrySchema]);

export const LinkEntrySchema = z.strictObject({
  type: z.literal("link"),
  id: IdSchema,
  kind: z.enum(LINK_KINDS),
  title: TitleSchema,
  sow: SowSchema,
  url: HttpsUrlSchema,
  deviations: DeviationsSchema.optional(),
  note: NoteSchema.optional(),
});

export const EntrySchema = z.discriminatedUnion("type", [TxEntrySchema, LinkEntrySchema]);

/** A hackathon host that must no longer answer (G4: the hackathon deploy is deleted, not stopped). */
export const RetiredDomainSchema = z.strictObject({
  host: z.string().refine((s) => {
    const d = normalizeDomain(s);
    return d !== null && !d.startsWith("*.") && d === s;
  }, { error: "expected a lower-case host name such as api.example.com" }),
  sow: SowSchema,
  note: NoteSchema.optional(),
});

export type AskEntry = z.output<typeof AskEntrySchema>;
export type AutoEntry = z.output<typeof AutoEntrySchema>;
export type OwnerEntry = z.output<typeof OwnerEntrySchema>;
export type SpikeEntry = z.output<typeof SpikeEntrySchema>;
export type RelayerEntry = z.output<typeof RelayerEntrySchema>;
export type StellarEntry = AskEntry | AutoEntry | OwnerEntry | SpikeEntry;
export type ToolEntry = AskEntry | AutoEntry;
export type BridgeEntry = ToolEntry & { tool: "bridge"; bridge: BridgeEvidence };
export type TxEntry = z.output<typeof TxEntrySchema>;
export type LinkEntry = z.output<typeof LinkEntrySchema>;
export type Entry = z.output<typeof EntrySchema>;
export type RetiredDomain = z.output<typeof RetiredDomainSchema>;

export const isBridgeEntry = (e: Entry): e is BridgeEntry => e.type === "tx" && (e.mode === "ask" || e.mode === "auto") && e.bridge !== undefined;

/** The bridge entry a relayer mint belongs to. */
export const bridgeEntryOfMint = (entries: readonly Entry[], mint: RelayerEntry): BridgeEntry | undefined =>
  entries.filter(isBridgeEntry).find((b) => b.bridge.mint === mint.hash);

export const EvidenceManifestSchema = z
  .strictObject({
    schema_version: z.literal(EVIDENCE_SCHEMA_VERSION),
    entries: z.array(EntrySchema).max(300),
    retired_domains: z.array(RetiredDomainSchema).max(20),
  })
  .superRefine((m, ctx) => {
    const ids = new Map<string, number>();
    const hashes = new Map<string, number>();
    m.entries.forEach((e, i) => {
      const seen = ids.get(e.id);
      if (seen !== undefined) ctx.addIssue({ code: "custom", path: ["entries", i, "id"], message: `duplicate id ${e.id} (also entries[${seen}])` });
      else ids.set(e.id, i);
      if (e.type !== "tx") return;
      const prev = hashes.get(e.hash);
      if (prev !== undefined) ctx.addIssue({ code: "custom", path: ["entries", i, "hash"], message: `this transaction is already entries[${prev}]` });
      else hashes.set(e.hash, i);
    });

    // A burn and its mint are two rows of one bridge operation: each names the other exactly once.
    const relayers = m.entries.flatMap((e, i) => (e.type === "tx" && e.mode === "relayer" ? [{ e, i }] : []));
    m.entries.forEach((e, i) => {
      if (!isBridgeEntry(e)) return;
      const mints = relayers.filter((r) => r.e.hash === e.bridge.mint);
      if (mints.length !== 1) {
        ctx.addIssue({ code: "custom", path: ["entries", i, "bridge", "mint"], message: "add the mint as its own relayer entry (mode relayer, network base-sepolia)" });
      } else if (mints[0]!.e.operation_id !== e.operation_id) {
        ctx.addIssue({ code: "custom", path: ["entries", mints[0]!.i, "operation_id"], message: `the mint belongs to operation ${e.operation_id} (entry ${e.id})` });
      }
    });
    for (const r of relayers) {
      const burns = m.entries.filter((e) => isBridgeEntry(e) && e.bridge.mint === r.e.hash);
      if (burns.length !== 1) ctx.addIssue({ code: "custom", path: ["entries", r.i, "hash"], message: "exactly one bridge entry must name this mint in bridge.mint" });
    }

    const hosts = new Set<string>();
    m.retired_domains.forEach((d, i) => {
      if (hosts.has(d.host)) ctx.addIssue({ code: "custom", path: ["retired_domains", i, "host"], message: `duplicate host ${d.host}` });
      hosts.add(d.host);
    });
  });

export type EvidenceManifest = z.output<typeof EvidenceManifestSchema>;

export type ManifestParse = { ok: true; manifest: EvidenceManifest } | { ok: false; issues: string[] };

/** Parses evidence.json (text or value); issues name the JSON path of each problem. */
export function parseManifest(input: unknown): ManifestParse {
  let value = input;
  if (typeof input === "string") {
    try {
      value = JSON.parse(input) as unknown;
    } catch (e) {
      return { ok: false, issues: [`not JSON: ${e instanceof Error ? e.message : String(e)}`] };
    }
  }
  const parsed = EvidenceManifestSchema.safeParse(value);
  if (parsed.success) return { ok: true, manifest: parsed.data };
  return { ok: false, issues: parsed.error.issues.map((i) => `${i.path.map(String).join(".") || "(root)"}: ${i.message}`) };
}
