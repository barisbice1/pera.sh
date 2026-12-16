import { StrKey } from "@stellar/stellar-sdk";
import type { xdr } from "@stellar/stellar-sdk";
import type { FlowSource } from "@pera/policy";
import { isSacOf } from "./assets";
import type { EffectsCollector } from "./collector";
import { scValAddress, scValAmount, scValU32, xdrText } from "./scval";

const TOKEN_EVENTS = new Set(["transfer", "mint", "burn", "clawback", "approve"]);
const TO_MUXED_ID_TYPES = new Set(["scvU64", "scvBytes", "scvString"]);

type TokenEvent =
  | { kind: "transfer"; from: string; to: string; amount: string }
  | { kind: "mint"; to: string; amount: string }
  | { kind: "burn" | "clawback"; from: string; amount: string }
  | { kind: "approve"; from: string; spender: string; amount: string; expirationLedger: number };

/**
 * Flows from simulation events. Only contract events inside successful calls count (failed
 * sub-calls were rolled back). Token-named events are read in two shapes:
 * - SAC (CAP-67): the last topic names the asset ("native" or "CODE:ISSUER"); the event is a
 *   verified SAC event only if the emitting contract is that asset's SAC.
 * - SEP-41: address topics only (Soroswap's test USDC, for example).
 * Every other contract event (SoroswapRouter swap, pair sync, ...) is ignored.
 */
export function decodeEvents(events: readonly xdr.DiagnosticEvent[], c: EffectsCollector): void {
  for (const diagnostic of events) {
    const event = diagnostic.event;
    if (event.type.name !== "contract" || event.contractId === null) continue;
    const contract = StrKey.encodeContract(event.contractId.value);
    c.touch(contract);
    if (!diagnostic.inSuccessfulContractCall) continue;
    const { topics, data } = event.body.v0;
    const head = topics[0];
    if (head?.type !== "scvSymbol") continue;
    const name = xdrText(head.sym);
    if (!TOKEN_EVENTS.has(name)) continue;

    const last = topics[topics.length - 1];
    if (last?.type === "scvString") {
      const parsed = readEvent(name, topics.slice(1, -1), data);
      if (parsed) apply(parsed, contract, "sac_event", isSacOf(contract, strictText(last.str)), c);
      else c.uncertain(`a "${name}" event from ${contract} matches neither the SAC nor the SEP-41 shape`);
    } else {
      const parsed = name === "clawback" ? null : readEvent(name, topics.slice(1), data);
      if (parsed) apply(parsed, contract, "sep41_event", false, c);
      else c.uncertain(`a "${name}" event from ${contract} matches neither the SAC nor the SEP-41 shape`);
    }
  }
}

/** A token transfer as an event carries it (from, to, base-10 amount); `asset` is the SAC asset topic, null in the SEP-41 shape. */
export interface TransferEvent {
  from: string;
  to: string;
  amount: string;
  asset: string | null;
}

/**
 * A "transfer" event's topics and data in either shape decodeEvents reads (CAP-67 SAC: transfer,
 * from, to, asset; SEP-41: transfer, from, to), e.g. from RPC getEvents; null for anything else.
 * It says nothing about the contract that emitted it: the caller checks that.
 */
export function readTransferEvent(topics: readonly xdr.ScVal[], data: xdr.ScVal): TransferEvent | null {
  const head = topics[0];
  if (head?.type !== "scvSymbol" || xdrText(head.sym) !== "transfer") return null;
  const last = topics[topics.length - 1];
  const sac = last?.type === "scvString";
  const parsed = readEvent("transfer", sac ? topics.slice(1, -1) : topics.slice(1), data);
  if (parsed?.kind !== "transfer") return null;
  return { from: parsed.from, to: parsed.to, amount: parsed.amount, asset: sac ? strictText(last.str) : null };
}

/**
 * Reads the topics after the name (without the SAC asset topic). Both shapes share the address
 * layout: transfer [from, to]; mint [to] or the older [admin, to]; burn [from]; clawback [from] or
 * the older [admin, from]; approve [from, spender] with data [amount, live_until_ledger].
 */
function readEvent(name: string, topics: readonly xdr.ScVal[], data: xdr.ScVal): TokenEvent | null {
  const addresses = topics.map(scValAddress);
  if (addresses.some((a) => a === null)) return null;
  const [a, b] = addresses as string[];
  switch (name) {
    case "transfer": {
      const amount = transferAmount(data);
      return addresses.length === 2 && a && b && amount ? { kind: "transfer", from: a, to: b, amount } : null;
    }
    case "mint": {
      const amount = transferAmount(data);
      const to = addresses.length === 1 ? a : addresses.length === 2 ? b : undefined;
      return to && amount ? { kind: "mint", to, amount } : null;
    }
    case "burn":
    case "clawback": {
      const amount = scValAmount(data);
      const from = addresses.length === 1 ? a : name === "clawback" && addresses.length === 2 ? b : undefined;
      return from && amount ? { kind: name, from, amount } : null;
    }
    case "approve": {
      const vec = data.type === "scvVec" ? data.vec : null;
      if (vec?.length !== 2) return null;
      const amount = scValAmount(vec[0]);
      const expirationLedger = scValU32(vec[1]);
      return addresses.length === 2 && a && b && amount && expirationLedger !== null ? { kind: "approve", from: a, spender: b, amount, expirationLedger } : null;
    }
    default:
      return null;
  }
}

/** Transfer and mint data: an i128, or CAP-67's map { amount, to_muxed_id } for muxed recipients. */
function transferAmount(data: xdr.ScVal): string | null {
  if (data.type !== "scvMap") return scValAmount(data);
  let amount: string | null = null;
  for (const { key, val } of data.map ?? []) {
    const k = key.type === "scvSymbol" ? xdrText(key.sym) : null;
    if (k === "amount" && amount === null) amount = scValAmount(val);
    else if (k !== "to_muxed_id" || !TO_MUXED_ID_TYPES.has(val.type)) return null;
  }
  return amount;
}

function apply(event: TokenEvent, contract: string, source: FlowSource, verifiedSac: boolean, c: EffectsCollector): void {
  const owner = c.owner;
  switch (event.kind) {
    case "transfer":
      if (event.from === owner) c.outflow({ asset: contract, amount: event.amount, counterparty: event.to, source, verifiedSac });
      if (event.to === owner) c.inflow({ asset: contract, amount: event.amount, counterparty: event.from, source, verifiedSac });
      break;
    case "mint":
      if (event.to === owner) c.inflow({ asset: contract, amount: event.amount, counterparty: "mint", source, verifiedSac });
      break;
    case "burn":
    case "clawback":
      // A clawback is not a burn the owner chose: it keeps its own counterparty.
      if (event.from === owner) c.outflow({ asset: contract, amount: event.amount, counterparty: event.kind, source, verifiedSac });
      break;
    case "approve":
      if (event.from === owner) c.allowance({ asset: contract, spender: event.spender, amount: event.amount, expirationLedger: event.expirationLedger, source, verifiedSac });
      break;
  }
}

function strictText(s: xdr.XdrString): string | null {
  try {
    return s.toStringStrict();
  } catch {
    return null;
  }
}
