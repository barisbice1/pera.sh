/**
 * The approval card (plan 5.5): what the owner sees before approving, and what prepare compares a
 * fresh build against. outflows and recipients are the two things that decide whether a rebuilt
 * step still matches what the owner looked at: more of an asset leaving, or value reaching an
 * address the card did not name, replaces the card instead of asking for a signature.
 */
import { STELLAR_NETWORK } from "@pera/core";
import { callOutflows, formatAmount, ownerFee, type ContractRegistry, type DecodedEffects, type JsonValue, type RequestFacts } from "@pera/policy";
import type { ApprovalCard, CardItem, ToolRegistry } from "../tools/types";

/** One step as the card needs it; a BuiltStep fits, and so do the stored effects of a step that already ran. */
export interface CardStep {
  effects: DecodedEffects;
  minOut?: { asset: string; amount: string } | null;
  summary?: CardItem[];
  warnings?: string[];
}

export interface CardInput {
  def: Pick<ToolRegistry[keyof ToolRegistry], "name" | "cardTitle" | "steps">;
  intent: JsonValue;
  facts: RequestFacts;
  /** The steps built so far, in order. */
  steps: readonly CardStep[];
  /** Why the owner is asked (the effects-phase decision). */
  decision: { rule: string; reason: string };
  /** The assistant's reason, shown verbatim. */
  reason: string;
  /** Epoch ms. */
  now: number;
  owner: string;
  registry: ContractRegistry;
}

/** Operation types whose `destination` receives value (plan 5.2 rule 4 l: payment destinations). */
const PAYING_OPS = new Set(["payment", "pathPaymentStrictSend", "pathPaymentStrictReceive", "createAccount", "accountMerge"]);

/** Every counterparty that receives value or an allowance from the owner, sorted and unique (the owner excluded). */
export function cardRecipients(effects: readonly DecodedEffects[], owner: string): string[] {
  const out = new Set<string>();
  for (const e of effects) {
    for (const f of e.outflows) out.add(f.counterparty);
    for (const a of e.allowances) out.add(a.spender);
    for (const op of e.ops) {
      const destination = op.details["destination"];
      if (PAYING_OPS.has(op.type) && typeof destination === "string") out.add(destination);
    }
  }
  out.delete(owner);
  return [...out].sort();
}

/**
 * The most the owner can be charged in fees across the steps, in stroops (ownerFee of each: a fee bump's
 * inner fee counts even when someone else pays the bump).
 */
function ownerFees(effects: readonly DecodedEffects[], owner: string): bigint {
  let total = 0n;
  for (const [i, e] of effects.entries()) total += ownerFee(e, owner, `steps[${i}]`);
  return total;
}

/** Warnings the pipeline adds whatever the tool said: the owner must see what kept the call out of auto. */
function generatedWarnings(effects: readonly DecodedEffects[]): string[] {
  const out: string[] = [];
  effects.forEach((e, i) => {
    const where = effects.length > 1 ? ` (step ${i + 1})` : "";
    if (e.kind === "transaction" && (e.timeBounds === null || e.timeBounds.maxTime === 0)) out.push(`This transaction never expires (no maxTime)${where}.`);
    if (e.soroban && !e.simulated) out.push(`The transaction could not be simulated${where}; its effects are not known.`);
    if (!e.fullyDecoded) out.push(`Some effects could not be decoded with certainty${where}.${e.notes.length ? ` ${e.notes.join(" ")}` : ""}`);
  });
  return out;
}

const unique = (items: readonly string[]): string[] => [...new Set(items)];

/**
 * Swap: the card's quote shows the lowest output any built step promises the owner. A step built
 * after the quote (a fresh Soroswap quote at build time, the swap after a trustline) can promise less
 * than resolve() quoted; the card states the floor the owner actually signs. prepare compares it, and
 * so does startNextStep when it builds the swap after a trustline step, before asking for a signature.
 */
function withQuoteFloor(facts: RequestFacts, steps: readonly CardStep[]): RequestFacts {
  if (facts.tool !== "swap" || facts.quote === null) return facts;
  let floor = amount(facts.quote.minOut);
  for (const s of steps) {
    if (s.minOut && s.minOut.asset === facts.assetOut && amount(s.minOut.amount) < floor) floor = amount(s.minOut.amount);
  }
  return floor === amount(facts.quote.minOut) ? facts : { ...facts, quote: { ...facts.quote, minOut: floor.toString() } };
}

export function buildCard(input: CardInput): ApprovalCard {
  const effects = input.steps.map((s) => s.effects);
  const outflows = callOutflows({
    tool: input.def.name,
    owner: input.owner,
    facts: input.facts,
    steps: input.steps.map((s) => ({ effects: s.effects, minOut: s.minOut ?? null })),
    registry: input.registry,
  });
  const fee = ownerFees(effects, input.owner);
  const items: CardItem[] = [
    ...input.steps.flatMap((s) => s.summary ?? []),
    { label: "Network", value: "Stellar testnet" },
    ...(fee > 0n ? [{ label: "Network fee (at most)", value: formatAmount(input.registry.xlmSac, fee, input.registry) }] : []),
  ];
  return {
    tool: input.def.name,
    title: input.def.cardTitle(input.intent),
    reason: input.reason,
    network: STELLAR_NETWORK,
    rule: input.decision.rule,
    ruleText: input.decision.reason,
    steps: input.def.steps(input.intent),
    items,
    warnings: unique([...input.steps.flatMap((s) => s.warnings ?? []), ...generatedWarnings(effects)]),
    effects,
    facts: withQuoteFloor(input.facts, input.steps),
    outflows: Object.fromEntries(Object.entries(outflows).map(([asset, amount]) => [asset, amount.toString()])),
    recipients: cardRecipients(effects, input.owner),
    createdAt: new Date(input.now).toISOString(),
  };
}

export interface CardDifference {
  /** Assets that would leave in a larger amount than the card shows (new assets included), sorted. */
  increased: string[];
  /** Counterparties the card does not name, sorted. */
  newRecipients: string[];
  /** Swap: the fresh quote promises the owner less than the card, or takes another route (plan 5.4). */
  worseQuote: boolean;
}

/** A stored amount; anything unreadable on the old card counts as zero, so the new card wins. */
function amount(value: unknown): bigint {
  return typeof value === "string" && /^\d{1,80}$/.test(value) ? BigInt(value) : 0n;
}

type SwapQuote = { route: unknown; minOut: unknown };

function swapQuote(facts: unknown): SwapQuote | null {
  if (facts === null || typeof facts !== "object" || (facts as { tool?: unknown }).tool !== "swap") return null;
  const quote = (facts as { quote?: unknown }).quote;
  return quote !== null && typeof quote === "object" ? (quote as SwapQuote) : null;
}

/**
 * Plan 5.4: a re-quote whose minimum output is lower than the card's refreshes the card, and so does
 * a switch of route (Soroswap ↔ classic path payment): a classic path payment pays only the owner, so
 * neither an outflow nor a recipient would show the change. An unreadable old quote lets the new card win.
 */
function quoteWorse(old: unknown, next: unknown): boolean {
  const after = swapQuote(next);
  if (after === null) return false;
  const before = swapQuote(old);
  if (before === null) return true;
  return before.route !== after.route || amount(after.minOut) < amount(before.minOut);
}

/** What the fresh card moves beyond the old one. Lower amounts and dropped recipients are fine. */
export function compareCards(
  old: Pick<ApprovalCard, "outflows" | "recipients"> & { facts?: unknown },
  next: Pick<ApprovalCard, "outflows" | "recipients"> & { facts?: unknown },
): CardDifference {
  const before = old.outflows && typeof old.outflows === "object" ? old.outflows : {};
  const known = new Set(Array.isArray(old.recipients) ? old.recipients : []);
  const increased = Object.keys(next.outflows)
    .filter((asset) => amount(next.outflows[asset]) > amount(Object.hasOwn(before, asset) ? before[asset] : undefined))
    .sort();
  const newRecipients = next.recipients.filter((r) => !known.has(r)).sort();
  return { increased, newRecipients, worseQuote: quoteWorse(old.facts, next.facts) };
}

/** True when the fresh card must replace the old one (plan 5.5: amount up or a new recipient; plan 5.4: a worse swap quote). */
export const cardMovedValue = (d: CardDifference): boolean => d.increased.length > 0 || d.newRecipients.length > 0 || d.worseQuote;
