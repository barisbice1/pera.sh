/**
 * The read-only half of the Soroswap spike (plan 5.4): simulate the built XDR exactly as Soroswap
 * returned it (no prepare, no assemble) and describe what came back, so the plan's open questions get
 * answers from a real run: does a prebuilt XDR simulate as it is, do its declared resources cover the
 * simulation, and are the token events SAC (CAP-67, asset topic) or SEP-41 (address topics only).
 */
import { BASE_FEE_STROOPS, NETWORK_PASSPHRASE } from "@pera/core/constants";
import type { FetchFn } from "@pera/swap";
import { FeeBumpTransaction, rpc, StrKey, TransactionBuilder, type Operation, type Transaction, type xdr } from "@stellar/stellar-sdk";

const SIMULATE_TIMEOUT_MS = 20_000;

export class RpcError extends Error {}

/** JSON-RPC simulateTransaction with the XDR as given; returns the raw result and its parsed form. */
export async function simulateRaw(
  fetchFn: FetchFn,
  rpcUrl: string,
  txXdr: string,
): Promise<{ raw: Record<string, unknown>; parsed: rpc.Api.SimulateTransactionResponse }> {
  const res = await fetchFn(rpcUrl, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "simulateTransaction", params: { transaction: txXdr } }),
    signal: AbortSignal.timeout(SIMULATE_TIMEOUT_MS),
  });
  const text = await res.text();
  let body: { id?: unknown; result?: Record<string, unknown>; error?: { code?: unknown; message?: unknown } };
  try {
    body = JSON.parse(text) as typeof body;
  } catch {
    throw new RpcError(`simulateTransaction answered HTTP ${res.status} with a body that is not JSON`);
  }
  if (body.error) throw new RpcError(`simulateTransaction JSON-RPC error ${String(body.error.code)}: ${String(body.error.message)}`);
  if (!res.ok || !body.result) throw new RpcError(`simulateTransaction answered HTTP ${res.status} without a result`);
  const raw = body.result;
  const parsed = rpc.parseRawSimulation({ id: String(body.id ?? 1), ...raw } as rpc.Api.RawSimulateTransactionResponse);
  return { raw, parsed };
}

const TOKEN_EVENTS = new Set(["transfer", "mint", "burn", "clawback", "approve"]);

export interface EventSummary {
  contract: string | null;
  type: string;
  successful: boolean;
  /** First topic when it is a symbol. */
  name: string | null;
  topics: number;
  /** sac: a token event with the CAP-67 asset topic last; sep41: address topics only; other: anything else. */
  shape: "sac" | "sep41" | "other";
}

export function summarizeEvents(events: readonly xdr.DiagnosticEvent[]): EventSummary[] {
  return events.map((d) => {
    const e = d.event;
    const topics = e.body.v0.topics;
    const head = topics[0];
    const name = head?.type === "scvSymbol" ? head.sym.toString() : null;
    const last = topics[topics.length - 1];
    const rest = topics.slice(1, last?.type === "scvString" ? -1 : undefined);
    let shape: EventSummary["shape"] = "other";
    if (e.type.name === "contract" && name !== null && TOKEN_EVENTS.has(name) && rest.length > 0 && rest.every((t) => t.type === "scvAddress")) {
      shape = last?.type === "scvString" && topics.length > 2 ? "sac" : "sep41";
    }
    return {
      contract: e.contractId === null ? null : StrKey.encodeContract(e.contractId.value),
      type: e.type.name,
      successful: d.inSuccessfulContractCall,
      name,
      topics: topics.length,
      shape,
    };
  });
}

export interface ResourceComparison {
  /** The XDR's own resource fee and the simulation's minimum, stroops. */
  xdrResourceFee: string | null;
  simulatedMinResourceFee: string | null;
  /** The XDR declares at least what the simulation needs. */
  feeCovers: boolean | null;
  instructions: { xdr: number | null; simulation: number | null };
  diskReadBytes: { xdr: number | null; simulation: number | null };
  writeBytes: { xdr: number | null; simulation: number | null };
  /** The XDR declares at least the simulated instructions, disk read bytes and write bytes; null when a side is missing. */
  resourcesCover: boolean | null;
  /** The envelope's fee, stroops (a fee bump's outer fee). */
  envelopeFee: string;
  /** The fee covers the declared resource fee plus the minimum inclusion fee: BASE_FEE_STROOPS per operation, one more for a fee bump. */
  envelopeFeeCovers: boolean | null;
  /** Authorization entries on the XDR's invokeHostFunction operations (null: none of those) and in the simulation's result. */
  auth: { xdr: number | null; simulation: number | null };
  /** Same ledger keys, read-only and read-write. */
  footprintSame: boolean | null;
  onlyInXdr: string[];
  onlyInSimulation: string[];
}

function sorobanDataOf(tx: Transaction): xdr.SorobanTransactionData | null {
  const ext = tx.tx.ext;
  return ext.type === "sorobanData" ? ext.sorobanData : null;
}

const keys = (list: readonly xdr.LedgerKey[]): string[] => list.map((k) => k.toXDR("base64")).sort();

/** declared >= simulated; null when either is missing. */
const atLeast = (r: { xdr: number | null; simulation: number | null }): boolean | null => (r.xdr === null || r.simulation === null ? null : r.xdr >= r.simulation);

/** The XDR's declared Soroban resources, fee and authorization against what the simulation reports. */
export function compareResources(txXdr: string, simulation: rpc.Api.SimulateTransactionResponse): ResourceComparison {
  const envelope = TransactionBuilder.fromXDR(txXdr, NETWORK_PASSPHRASE);
  const tx = envelope instanceof FeeBumpTransaction ? envelope.innerTransaction : envelope;
  const declared = sorobanDataOf(tx);
  const success = rpc.Api.isSimulationSuccess(simulation) ? simulation : null;
  const simulated = success ? success.transactionData.build() : null;
  const xdrFee = declared ? declared.resourceFee.toString() : null;
  const minFee = success ? String(success.minResourceFee) : null;
  const xdrKeys = declared ? { ro: keys(declared.resources.footprint.readOnly), rw: keys(declared.resources.footprint.readWrite) } : null;
  const simKeys = simulated ? { ro: keys(simulated.resources.footprint.readOnly), rw: keys(simulated.resources.footprint.readWrite) } : null;
  const flat = (k: { ro: string[]; rw: string[] }) => [...k.ro.map((x) => `ro:${x}`), ...k.rw.map((x) => `rw:${x}`)];
  const a = xdrKeys ? flat(xdrKeys) : [];
  const b = simKeys ? flat(simKeys) : [];
  const instructions = { xdr: declared ? declared.resources.instructions : null, simulation: simulated ? simulated.resources.instructions : null };
  const diskReadBytes = { xdr: declared ? declared.resources.diskReadBytes : null, simulation: simulated ? simulated.resources.diskReadBytes : null };
  const writeBytes = { xdr: declared ? declared.resources.writeBytes : null, simulation: simulated ? simulated.resources.writeBytes : null };
  // A limit below what the simulation used fails the transaction on chain, whatever the resource fee says.
  const covers = [instructions, diskReadBytes, writeBytes].map(atLeast);
  // The network takes the declared resource fee out of the envelope fee; what remains must still pay the inclusion fee.
  const inclusion = BigInt(BASE_FEE_STROOPS) * BigInt(tx.operations.length + (envelope instanceof FeeBumpTransaction ? 1 : 0));
  const invokes = tx.operations.filter((op): op is Operation.InvokeHostFunction => op.type === "invokeHostFunction");
  return {
    xdrResourceFee: xdrFee,
    simulatedMinResourceFee: minFee,
    feeCovers: xdrFee !== null && minFee !== null && /^\d+$/.test(minFee) ? BigInt(xdrFee) >= BigInt(minFee) : null,
    instructions,
    diskReadBytes,
    writeBytes,
    resourcesCover: covers.includes(false) ? false : covers.includes(null) ? null : true,
    envelopeFee: envelope.fee,
    envelopeFeeCovers: xdrFee !== null ? BigInt(envelope.fee) >= BigInt(xdrFee) + inclusion : null,
    auth: { xdr: invokes.length ? invokes.reduce((n, op) => n + (op.auth?.length ?? 0), 0) : null, simulation: success?.result ? success.result.auth.length : null },
    footprintSame: xdrKeys && simKeys ? a.length === b.length && a.every((x, i) => x === b[i]) : null,
    onlyInXdr: a.filter((x) => !b.includes(x)),
    onlyInSimulation: b.filter((x) => !a.includes(x)),
  };
}
