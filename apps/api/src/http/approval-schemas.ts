/**
 * What the /v1/approvals routes answer, as zod schemas: the card the owner reads (tools/types.ts) and
 * the approval around it (services/types.ts), with the decoded effects and request facts of
 * @pera/policy, which has no zod form of them. The OpenAPI generator turns these into components and
 * checks every captured answer against them; the type checks at the end keep them and the interfaces
 * in step, so neither can change alone.
 */
import { STELLAR_NETWORK } from "@pera/core/constants";
import { IsoTimestampSchema } from "@pera/core/types";
import { APPROVAL_STATUSES } from "@pera/db";
import { ToolSchema, type Allowance, type DecodedCall, type DecodedEffects, type DecodedOp, type Flow, type RequestFacts, type X402Offer } from "@pera/policy";
import { z } from "zod";
import { ToolResultSchema } from "../mcp/server";
import type { ApprovalsService, ApprovalView, PrepareResult } from "../services/types";
import type { ApprovalCard, CardItem, SigningRequest } from "../tools/types";

/** Any JSON value (decoded contract arguments, operation details). One instance, so the generator can name it. */
export const JsonValueSchema = z.json();

const ledger = z.number().int().min(0);
const FlowSourceSchema = z.enum(["sac_event", "sep41_event", "classic_op", "auth_tree"]);

const FlowSchema = z.strictObject({
  asset: z.string().describe("Asset contract id (the SAC id for classic assets, native XLM included)."),
  amount: z.string().describe("Smallest unit (stroops), as a decimal string."),
  counterparty: z.string().describe('Outflows: the recipient (G…/C…), "burn", "clawback" or a claimable balance id. Inflows: the sender, or "mint".'),
  source: FlowSourceSchema,
  verifiedSac: z.boolean(),
});

const AllowanceSchema = z.strictObject({
  asset: z.string(),
  spender: z.string(),
  amount: z.string(),
  expirationLedger: ledger,
  source: FlowSourceSchema,
  verifiedSac: z.boolean(),
});

const DecodedCallSchema = z.strictObject({
  contract: z.string(),
  fn: z.string(),
  args: z.array(JsonValueSchema),
  root: z.boolean().describe("The transaction's own host function."),
  authorizedByOwner: z.boolean(),
  depth: z.number().int().min(0),
});

const DecodedOpSchema = z.strictObject({
  index: z.number().int().min(0),
  type: z.string().describe('The XDR operation type, e.g. "payment" or "invokeHostFunction".'),
  source: z.string().nullable().describe("Explicit operation source; null means the transaction source."),
  details: z.record(z.string(), JsonValueSchema),
});

export const DecodedEffectsSchema = z
  .strictObject({
    kind: z.enum(["transaction", "auth_entry", "message"]),
    network: z.string(),
    source: z.string().nullable(),
    feeSource: z.string().nullable(),
    ops: z.array(DecodedOpSchema),
    soroban: z.boolean(),
    hostFunction: z.enum(["invokeContract", "createContract", "createContractV2", "uploadContractWasm"]).nullable(),
    declaredFee: z.string().nullable(),
    innerFee: z.string().optional().describe("Fee bumps only: the inner transaction's own fee, which its source pays if the bump is dropped."),
    simulatedFee: z.string().nullable(),
    timeBounds: z.strictObject({ minTime: z.number().int().min(0), maxTime: z.number().int().min(0) }).nullable(),
    preconditions: z.array(z.string()),
    simulated: z.boolean(),
    outflows: z.array(FlowSchema),
    inflows: z.array(FlowSchema),
    allowances: z.array(AllowanceSchema),
    calls: z.array(DecodedCallSchema),
    authExpirations: z.array(ledger),
    dataWrites: z.array(z.strictObject({ name: z.string(), value: z.string().nullable() })),
    message: z.string().nullable(),
    contracts: z.array(z.string()),
    fullyDecoded: z.boolean().describe("false when some movement of value could not be decoded with certainty; notes say why."),
    notes: z.array(z.string()),
  })
  .describe("What an artefact the owner would sign does, decoded by pera (@pera/policy DecodedEffects). Amounts are stroop strings, assets contract ids.");

const X402OfferSchema = z.strictObject({
  scheme: z.string(),
  network: z.string(),
  asset: z.string(),
  amount: z.string(),
  payTo: z.string(),
  maxTimeoutSeconds: z.number(),
});

const SignFactsSchema = z.discriminatedUnion("kind", [
  z.strictObject({ tool: z.literal("sign"), kind: z.literal("transaction"), effects: DecodedEffectsSchema }),
  z.strictObject({ tool: z.literal("sign"), kind: z.literal("auth_entry"), effects: DecodedEffectsSchema }),
  z.strictObject({ tool: z.literal("sign"), kind: z.literal("message"), message: z.string() }),
]);

export const RequestFactsSchema = z
  .discriminatedUnion("tool", [
    SignFactsSchema,
    z.strictObject({ tool: z.literal("write"), contract: z.string(), fn: z.string() }),
    z.strictObject({
      tool: z.literal("swap"),
      assetIn: z.string(),
      assetOut: z.string(),
      amountIn: z.string(),
      slippageBps: z.number().int(),
      quote: z
        .strictObject({ route: z.enum(["soroswap", "classic"]), amountIn: z.string(), minOut: z.string() })
        .nullable()
        .describe("The route chosen and the lowest output a built step promises the owner."),
    }),
    z.strictObject({ tool: z.literal("bridge"), amount: z.string(), destination: z.string().nullable() }),
    z.strictObject({ tool: z.literal("pay"), url: z.string(), host: z.string(), offer: X402OfferSchema.nullable() }),
  ])
  .describe("What the tool knew before it built anything, per tool (@pera/policy RequestFacts).");

export const SigningRequestSchema = z
  .discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("tx"), xdr: z.string(), hashHex: z.string() }),
    z.strictObject({ kind: z.literal("auth_entry"), preimageXdr: z.string(), hashHex: z.string(), validUntilLedger: ledger, entryXdr: z.string().optional() }),
    z.strictObject({ kind: z.literal("message"), message: z.string(), hashHex: z.string() }),
  ])
  .describe("Something the owner's key must sign. The browser computes hashHex again from the artefact and refuses to sign on a mismatch (plan 6.2).");

export const CardItemSchema = z
  .strictObject({ label: z.string(), value: z.string(), href: z.string().optional().describe("Explorer or resource link for the value.") })
  .describe("One line of the card.");

export const ApprovalCardSchema = z
  .strictObject({
    tool: ToolSchema,
    title: z.string(),
    reason: z.string().describe("The assistant's reason, verbatim."),
    network: z.literal(STELLAR_NETWORK),
    rule: z.string().describe("Why the owner is asked: the policy rule code."),
    ruleText: z.string(),
    steps: z.array(z.string()).describe('Step labels in order, e.g. ["approve", "burn"].'),
    items: z.array(CardItemSchema),
    warnings: z.array(z.string()),
    effects: z.array(DecodedEffectsSchema).describe("Effects of the steps built so far, in order."),
    facts: RequestFactsSchema,
    outflows: z.record(z.string(), z.string()).describe("Per-asset outflow of the call in stroops: what prepare compares a fresh build against."),
    recipients: z.array(z.string()).describe("Every counterparty that receives value or an allowance, sorted."),
    createdAt: IsoTimestampSchema,
  })
  .describe("What the owner sees before approving (plan 5.5).");

export const ApprovalViewSchema = z
  .strictObject({
    id: z.string(),
    operationId: z.string(),
    tool: ToolSchema,
    assistant: z.string().nullable().describe("The name the owner gave the assistant that asks; null when its token is gone."),
    status: z.enum(APPROVAL_STATUSES),
    step: z.number().int().min(0),
    card: ApprovalCardSchema,
    signingRequests: z.array(SigningRequestSchema).describe("What the owner must sign now (status awaiting_signature), else []."),
    signatureDeadline: IsoTimestampSchema.nullable(),
    expiresAt: IsoTimestampSchema,
    createdAt: IsoTimestampSchema,
    decidedAt: IsoTimestampSchema.nullable(),
    result: ToolResultSchema.nullable().describe("The outcome the assistant gets, once the call is decided."),
  })
  .describe("An approval as the dashboard sees it.");

export const ApprovalListSchema = z.strictObject({ items: z.array(ApprovalViewSchema) }).describe("GET /v1/approvals.");

export const PrepareResultSchema = z
  .strictObject({
    approval: ApprovalViewSchema,
    refreshed: z
      .boolean()
      .describe("true: the fresh build moved value beyond the card or the policy no longer allows it; the card was replaced (pending) or closed (denied) and there is nothing to sign."),
  })
  .describe("POST /v1/approvals/{id}/prepare.");

export const SignaturesResultSchema = ApprovalViewSchema.extend({
  next: z.boolean().describe("true when the step landed and the next one waits: sign its signingRequests, or prepare again if the card went back to pending."),
}).describe("POST /v1/approvals/{id}/signatures: the approval after the step, and whether another step follows.");

// Compile-time guards: the schemas and the interfaces stay assignable both ways. ToolResultSchema's
// objects are loose (its result is unknown), so `result` is checked one way only: every ToolResult fits.
type Out<S extends z.ZodType> = z.output<S>;
type ResultFree<T> = Omit<T, "result">;
type SignaturesAnswer = Awaited<ReturnType<ApprovalsService["submitSignatures"]>>;
const _interfacesFit = {
  cardItem: (v: CardItem): Out<typeof CardItemSchema> => v,
  card: (v: ApprovalCard): Out<typeof ApprovalCardSchema> => v,
  effects: (v: DecodedEffects): Out<typeof DecodedEffectsSchema> => v,
  facts: (v: RequestFacts): Out<typeof RequestFactsSchema> => v,
  signing: (v: SigningRequest): Out<typeof SigningRequestSchema> => v,
  view: (v: ApprovalView): Out<typeof ApprovalViewSchema> => v,
  list: (v: { items: ApprovalView[] }): Out<typeof ApprovalListSchema> => v,
  prepare: (v: PrepareResult): Out<typeof PrepareResultSchema> => v,
  signatures: (v: SignaturesAnswer): Out<typeof SignaturesResultSchema> => v,
};
const _schemasFit = {
  cardItem: (v: Out<typeof CardItemSchema>): CardItem => v,
  card: (v: Out<typeof ApprovalCardSchema>): ApprovalCard => v,
  effects: (v: Out<typeof DecodedEffectsSchema>): DecodedEffects => v,
  facts: (v: Out<typeof RequestFactsSchema>): RequestFacts => v,
  signing: (v: Out<typeof SigningRequestSchema>): SigningRequest => v,
  view: (v: Out<typeof ApprovalViewSchema>): ResultFree<ApprovalView> => v,
  list: (v: Out<typeof ApprovalListSchema>): { items: ResultFree<ApprovalView>[] } => v,
  prepare: (v: Out<typeof PrepareResultSchema>): Omit<PrepareResult, "approval"> & { approval: ResultFree<ApprovalView> } => v,
  signatures: (v: Out<typeof SignaturesResultSchema>): ResultFree<SignaturesAnswer> => v,
};
void _interfacesFit;
void _schemasFit;

// Assignability lets an optional field sit on one side only (a `memo?` added to ApprovalCard passes both
// checks above), so the key sets must match too, at every level the schemas spell out (unions: across
// their variants).
type KeysOf<T> = T extends unknown ? keyof T : never;
type SameKeys<A, B> = [Exclude<KeysOf<A>, KeysOf<B>> | Exclude<KeysOf<B>, KeysOf<A>>] extends [never] ? true : false;
type Effects = Out<typeof DecodedEffectsSchema>;
type Facts = Out<typeof RequestFactsSchema>;
const _sameKeys = {
  cardItem: true satisfies SameKeys<CardItem, Out<typeof CardItemSchema>>,
  card: true satisfies SameKeys<ApprovalCard, Out<typeof ApprovalCardSchema>>,
  effects: true satisfies SameKeys<DecodedEffects, Effects>,
  flow: true satisfies SameKeys<Flow, Effects["outflows"][number]>,
  allowance: true satisfies SameKeys<Allowance, Effects["allowances"][number]>,
  call: true satisfies SameKeys<DecodedCall, Effects["calls"][number]>,
  op: true satisfies SameKeys<DecodedOp, Effects["ops"][number]>,
  timeBounds: true satisfies SameKeys<NonNullable<DecodedEffects["timeBounds"]>, NonNullable<Effects["timeBounds"]>>,
  dataWrite: true satisfies SameKeys<DecodedEffects["dataWrites"][number], Effects["dataWrites"][number]>,
  facts: true satisfies SameKeys<RequestFacts, Facts>,
  offer: true satisfies SameKeys<X402Offer, NonNullable<Extract<Facts, { tool: "pay" }>["offer"]>>,
  quote: true satisfies SameKeys<NonNullable<Extract<RequestFacts, { tool: "swap" }>["quote"]>, NonNullable<Extract<Facts, { tool: "swap" }>["quote"]>>,
  signing: true satisfies SameKeys<SigningRequest, Out<typeof SigningRequestSchema>>,
  view: true satisfies SameKeys<ApprovalView, Out<typeof ApprovalViewSchema>>,
  prepare: true satisfies SameKeys<PrepareResult, Out<typeof PrepareResultSchema>>,
  signatures: true satisfies SameKeys<SignaturesAnswer, Out<typeof SignaturesResultSchema>>,
};
void _sameKeys;
