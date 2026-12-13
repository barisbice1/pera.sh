// Account data entries straight from Horizon. Grant checks read them on every call, uncached (plan 5.6).
import { PeraError, errorMessage } from "@pera/core/errors";
import { GRANT_DATA_NAME, parseGrantRecordValue } from "../pure/owner-tx";
import { assertAccountId } from "../pure/validate";
import { stellarEndpoints, stellarFetch } from "./clients";
import { log } from "./internal";

const HORIZON_TIMEOUT_MS = 15_000;

/** Base64 value of the account's data entry `name`; null when the entry or the account does not exist. */
export async function readDataEntry(address: string, name: string): Promise<string | null> {
  assertAccountId(address, "address");
  if (typeof name !== "string" || name.length === 0 || new TextEncoder().encode(name).length > 64) {
    throw new PeraError("invalid_data_name", "data entry names are 1-64 bytes");
  }
  const url = `${stellarEndpoints().horizonUrl.replace(/\/+$/, "")}/accounts/${address}/data/${encodeURIComponent(name)}`;
  let res: Response;
  try {
    // Horizon answers with Cache-Control: no-store; no cache sits in between on the server.
    res = await stellarFetch()(url, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(HORIZON_TIMEOUT_MS) });
  } catch (e) {
    throw new PeraError("horizon_error", `cannot read data entry ${name} of ${address}: ${errorMessage(e)}`, { cause: e });
  }
  if (res.status === 404) return null;
  if (!res.ok) {
    throw new PeraError("horizon_error", `Horizon returned ${res.status} for data entry ${name} of ${address}`, {
      details: { status: res.status },
    });
  }
  let body: unknown;
  try {
    body = await res.json();
  } catch (e) {
    throw new PeraError("horizon_error", `unreadable Horizon response for data entry ${name}`, { cause: e });
  }
  const value = (body as { value?: unknown } | null)?.value;
  if (typeof value !== "string") throw new PeraError("horizon_error", `Horizon response for data entry ${name} has no value`);
  return value;
}

/**
 * The owner's on-chain grant record (pera.grant) as 64-char lower-case hex, read live from Horizon;
 * null when absent. A value that is not 32 bytes is no grant record pera wrote, so it reads as null too.
 */
export async function readGrantRecordHex(owner: string): Promise<string | null> {
  const value = await readDataEntry(owner, GRANT_DATA_NAME);
  const hex = parseGrantRecordValue(value);
  if (value !== null && hex === null) log.warn({ owner }, "pera.grant holds a value that is not a 32-byte hash");
  return hex;
}
