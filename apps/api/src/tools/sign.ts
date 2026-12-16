/**
 * sign tool (plan 5.4, SOW D2.2): the owner signs something the assistant brings, on Stellar testnet.
 * - transaction: a TransactionEnvelope from the owner (the inner source of a fee bump). pera never
 *   changes it; a Soroban one is simulated again only to read what it moves. submit: pera sends it.
 * - auth_entry: a SorobanAuthorizationEntry for the owner's address, signed until a near ledger.
 * - message: a SEP-53 message.
 * Every hash is computed here on the testnet passphrase. The policy, not this tool, refuses what the
 * fixed rules forbid (foreign sources, setOptions, accountMerge, pera.* keys, "pera:" messages).
 */
import { LEDGER_SECONDS } from "@pera/core/constants";
import { PeraError } from "@pera/core/errors";
import type { DecodedEffects, RequestFacts } from "@pera/policy";
import { decodeAuthEntry, decodeMessage, sep53HashHex, txHashHex, verifySep53 } from "@pera/stellar";
import { extractBaseAddress, rpc, type xdr } from "@stellar/stellar-sdk";
import { z } from "zod";
import { inputBase } from "./common";
import { authValidUntil, parseAuthEntry, requireOwnerEntry, signOwnerEntry, withSignatureExpiration } from "./sign-auth";
import { addressHref, cardItem, decodeWarnings, feeItem, flowItems, validityItem } from "./sign-card";
import {
  checkSignable,
  feeBumpStep,
  feeBumpWarnings,
  hasInvokeOp,
  maxTimeOf,
  minTimeOf,
  parseSignableTransaction,
  signedForNetwork,
  sorobanDataOf,
  type SignableTransaction,
} from "./sign-tx";
import { decodeTx, txStep } from "./steps";
import type { BuiltStep, CardItem, StepOutcome, StepSigner, ToolContext, ToolDefinition } from "./types";

/** SEP-53 messages are short confirmations; 2 KB of UTF-8 keeps the card readable. */
export const MESSAGE_MAX_BYTES = 2048;
/** Base64 of the largest envelope the network accepts (~129 KB) with room to spare. */
const XDR_MAX_CHARS = 200_000;

/** Plan 5.4: a transaction without maxTime can only be signed with the owner's approval. */
export const NO_EXPIRY_WARNING = "No expiry: pera will only ask, never auto-sign it";

const signInput = z
  .object({
    ...inputBase,
    kind: z.enum(["transaction", "auth_entry", "message"]).describe('What to sign: "transaction", "auth_entry" or "message".'),
    xdr: z
      .string()
      .trim()
      .min(1)
      .max(XDR_MAX_CHARS)
      .optional()
      .describe("kind transaction: a base64 TransactionEnvelope. kind auth_entry: a base64 SorobanAuthorizationEntry. Not used for messages."),
    message: z
      .string()
      .min(1)
      .max(MESSAGE_MAX_BYTES)
      .refine((m) => Buffer.byteLength(m, "utf8") <= MESSAGE_MAX_BYTES, { error: `message: at most ${MESSAGE_MAX_BYTES} bytes of UTF-8` })
      .refine((m) => !/\p{Cs}/u.test(m), { error: "message: not valid Unicode text (unpaired surrogate)" })
      .optional()
      .describe(`kind message: the text to sign (SEP-53), at most ${MESSAGE_MAX_BYTES} bytes of UTF-8.`),
    submit: z.boolean().optional().describe("kind transaction only: true = pera submits it and returns the hash; false (default) = pera returns the signed envelope."),
  })
  .superRefine((v, ctx) => {
    const issue = (field: string, message: string) => ctx.addIssue({ code: "custom", path: [field], message });
    if (v.kind === "message") {
      if (v.message === undefined) issue("message", 'message is required for kind "message"');
      if (v.xdr !== undefined) issue("xdr", 'xdr is not used with kind "message"');
    } else {
      if (v.xdr === undefined) issue("xdr", `xdr is required for kind "${v.kind}"`);
      if (v.message !== undefined) issue("message", `message is not used with kind "${v.kind}"`);
    }
    if (v.kind !== "transaction" && v.submit === true) issue("submit", 'submit applies to kind "transaction" only');
  });

type SignInput = z.output<typeof signInput>;

/** JSON-safe (operations.effects): the artefact exactly as given, never re-encoded. */
export type SignIntent = { kind: "transaction"; xdr: string; submit: boolean } | { kind: "auth_entry"; xdr: string } | { kind: "message"; message: string };

function required(value: string | undefined, field: string): string {
  // The schema guarantees the field for its kind; this keeps the types honest.
  if (value === undefined) throw new PeraError("invalid_input", `${field} is required`);
  return value;
}

const decodeOptions = (tctx: ToolContext) => ({ owner: tctx.owner.address, registry: tctx.app.registry });

/** Effects of the entry as it will be signed: with the expiration pera sets, so policy rule 4 o sees it. */
function entryEffects(tctx: ToolContext, entry: xdr.SorobanAuthorizationEntry, validUntil: number): DecodedEffects {
  return decodeAuthEntry(withSignatureExpiration(entry, validUntil).toXDR("base64"), decodeOptions(tctx));
}

/** A fresh simulation of the (inner) transaction for its events; the envelope itself is never touched. */
async function simulateIfSoroban(tctx: ToolContext, t: SignableTransaction): Promise<rpc.Api.SimulateTransactionResponse | null> {
  return hasInvokeOp(t.inner) ? tctx.app.stellar.simulate(t.inner) : null;
}

const firstLine = (s: string): string => (s.split("\n", 1)[0] ?? s).slice(0, 300);

// ── transaction ────────────────────────────────────────────────────────────

function transactionSummary(tctx: ToolContext, t: SignableTransaction, effects: DecodedEffects, submit: boolean): CardItem[] {
  const owner = tctx.owner.address;
  const registry = tctx.app.registry;
  const source = effects.source ?? extractBaseAddress(t.inner.source);
  const ops = effects.ops.map((o) => (o.source !== null && o.source !== owner ? `${o.type} (source ${o.source})` : o.type));
  return [
    cardItem("Source", source, addressHref(source)),
    cardItem("Operations", ops.join(", ")),
    ...effects.calls.filter((c) => c.root).map((c) => cardItem("Calls", `${c.fn} on ${c.contract}`, addressHref(c.contract))),
    ...flowItems(effects, registry),
    ...effects.dataWrites.map((w) => cardItem("Data", w.value === null ? `deletes "${w.name}"` : `sets "${w.name}"`)),
    ...feeItem(effects, owner, registry),
    validityItem(maxTimeOf(t.inner)),
    cardItem("Submit", submit ? "pera submits it once signed" : "pera returns it signed and does not submit it"),
  ];
}

function transactionWarnings(tctx: ToolContext, t: SignableTransaction, effects: DecodedEffects, simulation: rpc.Api.SimulateTransactionResponse | null, submit: boolean): string[] {
  const owner = tctx.owner.address;
  const warnings: string[] = [];
  if (maxTimeOf(t.inner) === 0) warnings.push(NO_EXPIRY_WARNING);
  const minTime = minTimeOf(t.inner);
  if (minTime * 1000 > tctx.app.clock.now()) warnings.push(`Not valid before ${new Date(minTime * 1000).toISOString()}`);
  if (effects.preconditions.length > 0) warnings.push(`Preconditions beyond time bounds (${effects.preconditions.join(", ")}): pera will only ask, never auto-sign it`);
  const others = [...new Set(effects.ops.flatMap((o) => (o.source !== null && o.source !== owner ? [o.source] : [])))];
  if (others.length > 0) warnings.push(`Also needs the signature of ${others.join(", ")}: pera signs only for the owner`);
  if (simulation !== null) {
    if (rpc.Api.isSimulationError(simulation)) {
      warnings.push(`The simulation failed (${firstLine(simulation.error)}): submitting it now would fail`);
    } else if (rpc.Api.isSimulationRestore(simulation)) {
      warnings.push("Archived ledger entries must be restored before this transaction can run");
    } else {
      const data = sorobanDataOf(t.inner);
      const declared = data === null ? null : BigInt(String(data.resourceFee));
      if (declared !== null && /^\d+$/.test(simulation.minResourceFee) && BigInt(simulation.minResourceFee) > declared) {
        warnings.push(`The resource fee (${declared} stroops) is below what the simulation needs now (${simulation.minResourceFee} stroops): it may fail on chain`);
      }
    }
  }
  warnings.push(...feeBumpWarnings(tctx, t, submit), ...decodeWarnings(effects));
  return warnings;
}

async function buildTransaction(tctx: ToolContext, intent: Extract<SignIntent, { kind: "transaction" }>): Promise<BuiltStep> {
  const t = parseSignableTransaction(intent.xdr);
  checkSignable(tctx, t, intent.submit);
  const simulation = await simulateIfSoroban(tctx, t);
  const effects = decodeTx(tctx, intent.xdr, simulation);
  const maxTime = maxTimeOf(t.inner);
  const staleAt = maxTime > 0 ? maxTime * 1000 : null;
  const summary = transactionSummary(tctx, t, effects, intent.submit);
  const warnings = transactionWarnings(tctx, t, effects, simulation, intent.submit);
  if (t.feeBump) return feeBumpStep({ tctx, t: { ...t, feeBump: t.feeBump }, submit: intent.submit, effects, staleAt, summary, warnings });
  return txStep({ tctx, label: "transaction", kind: "sign_tx", xdr: intent.xdr, hashHex: txHashHex(intent.xdr), effects, staleAt, summary, warnings, submit: intent.submit });
}

// ── auth_entry ─────────────────────────────────────────────────────────────

async function buildAuthEntry(tctx: ToolContext, intent: Extract<SignIntent, { kind: "auth_entry" }>): Promise<BuiltStep> {
  const owner = tctx.owner.address;
  const entry = parseAuthEntry(intent.xdr);
  const { expiration } = requireOwnerEntry(entry, owner);
  const latest = (await tctx.app.stellar.latestLedger()).sequence;
  const validUntil = authValidUntil(expiration, latest);
  const effects = entryEffects(tctx, entry, validUntil);
  const root = effects.calls.find((c) => c.depth === 0);
  const nested = effects.calls.length - (root ? 1 : 0);
  const minutes = Math.max(1, Math.round(((validUntil - latest) * LEDGER_SECONDS) / 60));
  const summary: CardItem[] = [
    ...(root ? [cardItem("Authorizes", `${root.fn} on ${root.contract}${nested > 0 ? ` and ${nested} nested call(s)` : ""}`, addressHref(root.contract))] : []),
    cardItem("Signer", owner, addressHref(owner)),
    ...flowItems(effects, tctx.app.registry),
    cardItem("Valid until", `ledger ${validUntil} (about ${minutes} min)`),
  ];
  const warnings = [
    ...(expiration > validUntil ? [`The entry asked to stay valid until ledger ${expiration}; pera signs it until ledger ${validUntil}`] : []),
    ...decodeWarnings(effects),
  ];
  return {
    label: "auth_entry",
    effects,
    // The signature is worthless once ledger validUntil has closed.
    staleAt: tctx.app.clock.now() + (validUntil - latest) * LEDGER_SECONDS * 1000,
    summary,
    warnings,
    async execute(signer: StepSigner): Promise<StepOutcome> {
      const signed = await signOwnerEntry(tctx, signer, intent.xdr, validUntil);
      return {
        status: "succeeded",
        chainTxs: [],
        result: { signed_entry_xdr: signed, valid_until_ledger: validUntil },
        unsubmitted: { kind: "auth_entry", hash: null, validUntil: null },
      };
    },
  };
}

// ── message ────────────────────────────────────────────────────────────────

function buildMessage(tctx: ToolContext, intent: Extract<SignIntent, { kind: "message" }>): BuiltStep {
  const owner = tctx.owner.address;
  const hashHex = sep53HashHex(intent.message);
  return {
    label: "message",
    effects: decodeMessage(intent.message, decodeOptions(tctx)),
    staleAt: null,
    summary: [cardItem("Message", intent.message), cardItem("Signer", owner, addressHref(owner)), cardItem("Format", "SEP-53 signed message")],
    warnings: [],
    async execute(signer: StepSigner): Promise<StepOutcome> {
      const signature = await signer.sign({ kind: "message", message: intent.message, hashHex });
      // Signers already verify; a message signature is handed out as is, so check once more here.
      if (!verifySep53(owner, intent.message, signature)) throw new PeraError("bad_signature", "The signature is not the owner's SEP-53 signature of this message.");
      return {
        status: "succeeded",
        chainTxs: [],
        result: { signature: Buffer.from(signature).toString("base64"), public_key: owner, hash: hashHex },
        unsubmitted: { kind: "message", hash: null, validUntil: null },
      };
    },
  };
}

// ── tool ───────────────────────────────────────────────────────────────────

export const signTool: ToolDefinition<SignInput, SignIntent> = {
  name: "sign",
  title: "Sign with the owner's wallet",
  description: [
    "Signs with the owner's Stellar testnet wallet.",
    'kind "transaction": xdr is a base64 TransactionEnvelope whose source (the inner source of a fee bump) is the owner; pera never changes it.',
    'A Soroban transaction must be assembled, with any authorization entry for the owner already signed (kind "auth_entry" first).',
    "With submit true pera submits it and returns the hash; otherwise it returns signed_xdr.",
    'kind "auth_entry": xdr is a base64 SorobanAuthorizationEntry for the owner\'s address; returns signed_entry_xdr.',
    `kind "message": a SEP-53 message of at most ${MESSAGE_MAX_BYTES} bytes; returns the base64 signature.`,
    "pera computes every hash itself on Stellar testnet.",
    'setOptions, accountMerge, writes to pera.* data keys, messages starting with "pera:" and transactions from another source are always refused.',
    "Depending on the owner's policy the call runs at once or waits for the owner's approval (pending_approval).",
  ].join(" "),
  input: signInput,

  requestFacts(input: SignInput, tctx: ToolContext): RequestFacts {
    switch (input.kind) {
      case "transaction": {
        const envelopeXdr = required(input.xdr, "xdr");
        // Already signed for another network: the request phase denies it (network_not_testnet).
        const network = signedForNetwork(envelopeXdr);
        if (network !== null) return { tool: "sign", kind: "transaction", effects: { ...decodeTx(tctx, envelopeXdr), network } };
        parseSignableTransaction(envelopeXdr);
        return { tool: "sign", kind: "transaction", effects: decodeTx(tctx, envelopeXdr) };
      }
      case "auth_entry": {
        const entryXdr = required(input.xdr, "xdr");
        parseAuthEntry(entryXdr);
        return { tool: "sign", kind: "auth_entry", effects: decodeAuthEntry(entryXdr, decodeOptions(tctx)) };
      }
      case "message":
        return { tool: "sign", kind: "message", message: required(input.message, "message") };
    }
  },

  async resolve(input: SignInput, tctx: ToolContext): Promise<{ intent: SignIntent; facts: RequestFacts }> {
    switch (input.kind) {
      case "transaction": {
        const envelopeXdr = required(input.xdr, "xdr");
        const submit = input.submit ?? false;
        const t = parseSignableTransaction(envelopeXdr);
        checkSignable(tctx, t, submit);
        const effects = decodeTx(tctx, envelopeXdr, await simulateIfSoroban(tctx, t));
        return { intent: { kind: "transaction", xdr: envelopeXdr, submit }, facts: { tool: "sign", kind: "transaction", effects } };
      }
      case "auth_entry": {
        const entryXdr = required(input.xdr, "xdr");
        const entry = parseAuthEntry(entryXdr);
        const { expiration } = requireOwnerEntry(entry, tctx.owner.address);
        const validUntil = authValidUntil(expiration, (await tctx.app.stellar.latestLedger()).sequence);
        return { intent: { kind: "auth_entry", xdr: entryXdr }, facts: { tool: "sign", kind: "auth_entry", effects: entryEffects(tctx, entry, validUntil) } };
      }
      case "message": {
        const message = required(input.message, "message");
        return { intent: { kind: "message", message }, facts: { tool: "sign", kind: "message", message } };
      }
    }
  },

  steps: (intent) => [intent.kind],

  async build(intent, index, _done, tctx) {
    if (index !== 0) throw new PeraError("invalid_step", `sign has a single step, not step ${index}`);
    switch (intent.kind) {
      case "transaction":
        return buildTransaction(tctx, intent);
      case "auth_entry":
        return buildAuthEntry(tctx, intent);
      case "message":
        return buildMessage(tctx, intent);
    }
  },

  cardTitle(intent) {
    switch (intent.kind) {
      case "transaction":
        return "Sign a transaction";
      case "auth_entry":
        return "Sign an authorization";
      case "message":
        return "Sign a message";
    }
  },

  finish: (_intent, outcomes) => ({ status: "succeeded", result: outcomes.at(-1)?.result ?? null }),
};
