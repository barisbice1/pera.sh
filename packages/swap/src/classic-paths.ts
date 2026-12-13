import { HORIZON_URL, PeraError, fromStroops, toStroops } from "@pera/core";
import { Asset } from "@stellar/stellar-sdk";
import { z } from "zod";
import { horizonAssetName } from "./assets";
import { type FetchFn, fetchText, parseJson } from "./http";
import { toAmount } from "./slippage";

export interface StrictSendPath {
  sourceAsset: Asset;
  /** Stroops. */
  sourceAmount: string;
  destAsset: Asset;
  /** Stroops the destination would receive at the current order book, before slippage. */
  destinationAmount: string;
  /** Intermediate assets, at most 5. */
  path: Asset[];
}

export interface StrictSendQuery {
  sourceAsset: Asset;
  /** Stroops. */
  sourceAmount: string | bigint;
  destAsset: Asset;
  /**
   * The owner. Not sent: Horizon takes destination_account or destination_assets, never both
   * (400), and querying by asset also finds paths before the owner trusts destAsset.
   */
  destination?: string;
  horizonUrl?: string;
  fetch?: FetchFn;
  timeoutMs?: number;
}

// Unknown asset types are skipped per record (toAsset), not fatal for the whole response.
const HorizonAssetSchema = z.object({
  asset_type: z.string(),
  asset_code: z.string().optional(),
  asset_issuer: z.string().optional(),
});

/** Horizon's Path resource (protocols/horizon Path: code and issuer are omitted for native). */
const PathRecordSchema = z.object({
  source_asset_type: z.string(),
  source_asset_code: z.string().optional(),
  source_asset_issuer: z.string().optional(),
  source_amount: z.string(),
  destination_asset_type: z.string(),
  destination_asset_code: z.string().optional(),
  destination_asset_issuer: z.string().optional(),
  destination_amount: z.string(),
  path: z.array(HorizonAssetSchema),
});

const PathsResponseSchema = z.object({ _embedded: z.object({ records: z.array(PathRecordSchema) }) });

function toAsset(type: string, code: string | undefined, issuer: string | undefined): Asset | null {
  if (type === "native") return Asset.native();
  if ((type !== "credit_alphanum4" && type !== "credit_alphanum12") || !code || !issuer) return null;
  try {
    return new Asset(code, issuer);
  } catch {
    return null;
  }
}

/**
 * Classic fallback (plan 5.4, B path): GET /paths/strict-send for exactly `sourceAmount` of
 * `sourceAsset` into `destAsset`. Returns the paths Horizon found, best output first; an empty
 * list means no classic route. Amounts are stroops.
 */
export async function findStrictSendPaths(q: StrictSendQuery): Promise<StrictSendPath[]> {
  const amount = toAmount(q.sourceAmount, "sourceAmount");
  if (amount <= 0n) throw new PeraError("swap_invalid_amount", "sourceAmount must be positive");
  if (q.sourceAsset.equals(q.destAsset)) throw new PeraError("swap_same_asset", "source and destination are the same asset");
  const params = new URLSearchParams();
  if (q.sourceAsset.isNative()) {
    params.set("source_asset_type", "native");
  } else {
    params.set("source_asset_type", q.sourceAsset.getAssetType());
    params.set("source_asset_code", q.sourceAsset.getCode());
    params.set("source_asset_issuer", q.sourceAsset.getIssuer() ?? "");
  }
  params.set("source_amount", fromStroops(amount));
  params.set("destination_assets", horizonAssetName(q.destAsset));
  const base = (q.horizonUrl ?? HORIZON_URL).replace(/\/+$/, "");
  const fetchFn: FetchFn = q.fetch ?? ((url, init) => fetch(url, init));
  const res = await fetchText(fetchFn, `${base}/paths/strict-send?${params.toString()}`, { method: "GET", headers: { Accept: "application/json" } }, {
    timeoutMs: q.timeoutMs ?? 10_000,
    service: "horizon",
  });
  const json = parseJson(res.text);
  if (res.status < 200 || res.status >= 300) {
    const detail = json && typeof json === "object" && "detail" in json ? String((json as { detail: unknown }).detail).slice(0, 300) : undefined;
    throw new PeraError("horizon_paths_failed", `Horizon /paths/strict-send answered ${res.status}`, { details: { status: res.status, detail } });
  }
  const parsed = PathsResponseSchema.safeParse(json);
  if (!parsed.success) {
    throw new PeraError("horizon_bad_response", "Horizon /paths/strict-send returned an unexpected body", {
      details: { issues: parsed.error.issues.slice(0, 5).map((i) => `${i.path.join(".")}: ${i.message}`) },
    });
  }
  const paths: StrictSendPath[] = [];
  for (const r of parsed.data._embedded.records) {
    const src = toAsset(r.source_asset_type, r.source_asset_code, r.source_asset_issuer);
    const dst = toAsset(r.destination_asset_type, r.destination_asset_code, r.destination_asset_issuer);
    const hops = r.path.map((a) => toAsset(a.asset_type, a.asset_code, a.asset_issuer));
    // Only paths for exactly what was asked; anything else is skipped rather than trusted.
    if (!src || !dst || !src.equals(q.sourceAsset) || !dst.equals(q.destAsset) || hops.some((h) => h === null) || hops.length > 5) continue;
    let sourceAmount: bigint;
    let destinationAmount: bigint;
    try {
      sourceAmount = toStroops(r.source_amount);
      destinationAmount = toStroops(r.destination_amount);
    } catch {
      continue;
    }
    if (sourceAmount !== amount || destinationAmount <= 0n) continue;
    paths.push({
      sourceAsset: src,
      sourceAmount: sourceAmount.toString(),
      destAsset: dst,
      destinationAmount: destinationAmount.toString(),
      path: hops as Asset[],
    });
  }
  return paths.sort((a, b) => {
    const d = BigInt(b.destinationAmount) - BigInt(a.destinationAmount);
    return d > 0n ? 1 : d < 0n ? -1 : a.path.length - b.path.length;
  });
}
