import { Address, scValToBigInt, StrKey, xdr } from "@stellar/stellar-sdk";
import type { JsonValue } from "@pera/policy";

/**
 * JSON-safe ScVal (see JsonValue in @pera/policy): integers wider than 32 bits, timepoints and
 * durations as decimal strings; bytes as 0x-hex; strings as UTF-8 (0x-hex when not valid UTF-8);
 * addresses as strkeys (muxed resolved to their base); maps as objects when every key is a symbol
 * or string, else as [key, value] pairs. Host-internal types become tagged strings.
 */
export function scValToJson(value: xdr.ScVal): JsonValue {
  return convert(value, { lossy: false });
}

/**
 * Converts call arguments. `lossless` is false when a value only has a tagged-string stand-in
 * (contract instances, ledger keys, executable tags): such arguments count as not decodable.
 */
export function scValsToJson(values: readonly xdr.ScVal[]): { json: JsonValue[]; lossless: boolean } {
  const state = { lossy: false };
  const json = values.map((v) => convert(v, state));
  return { json, lossless: !state.lossy };
}

/** Strkey of an ScAddress: G… accounts, C… contracts, muxed ones as their G…/C… base, B…/L… otherwise. */
export function scAddressToString(address: xdr.ScAddress): string {
  switch (address.type) {
    case "scAddressTypeAccount":
      return StrKey.encodeEd25519PublicKey(address.accountId.ed25519.toBytes());
    case "scAddressTypeContract":
      return StrKey.encodeContract(address.contractId.value);
    case "scAddressTypeMuxedAccount":
      return StrKey.encodeEd25519PublicKey(address.muxedAccount.ed25519.toBytes());
    case "scAddressTypeMuxedContract":
      return StrKey.encodeContract(address.muxedContract.contractId.value);
    default:
      return Address.fromScAddress(address).toString();
  }
}

/** The address an ScVal holds, or null when it is not an address. */
export function scValAddress(value: xdr.ScVal | undefined): string | null {
  return value?.type === "scvAddress" ? scAddressToString(value.address) : null;
}

/** A token amount: a non-negative i128 as a decimal string, else null. */
export function scValAmount(value: xdr.ScVal | undefined): string | null {
  if (value?.type !== "scvI128") return null;
  const n = scValToBigInt(value);
  return n < 0n ? null : n.toString();
}

export function scValU32(value: xdr.ScVal | undefined): number | null {
  return value?.type === "scvU32" ? value.u32 : null;
}

/** Symbol or string contents (0x-hex when the bytes are not UTF-8). */
export function xdrText(s: xdr.XdrString): string {
  try {
    return s.toStringStrict();
  } catch {
    return hex(s.bytes);
  }
}

export const hex = (bytes: Uint8Array): string => `0x${xdr.encodeBytes(bytes, "hex")}`;

function convert(v: xdr.ScVal, state: { lossy: boolean }): JsonValue {
  switch (v.type) {
    case "scvBool":
      return v.b;
    case "scvVoid":
      return null;
    case "scvError":
      return `error:${v.error.type}:${v.error.type === "sceContract" ? v.error.contractCode : v.error.code.name}`;
    case "scvU32":
      return v.u32;
    case "scvI32":
      return v.i32;
    case "scvU64":
      return v.u64.toString();
    case "scvI64":
      return v.i64.toString();
    case "scvTimepoint":
      return v.timepoint.toString();
    case "scvDuration":
      return v.duration.toString();
    case "scvU128":
    case "scvI128":
    case "scvU256":
    case "scvI256":
      return scValToBigInt(v).toString();
    case "scvBytes":
      return hex(v.bytes.value);
    case "scvString":
      return xdrText(v.str);
    case "scvSymbol":
      return xdrText(v.sym);
    case "scvVec":
      return (v.vec ?? []).map((item) => convert(item, state));
    case "scvMap":
      return mapToJson(v.map ?? [], state);
    case "scvAddress":
      return scAddressToString(v.address);
    case "scvContractInstance":
      state.lossy = true;
      return "contract_instance";
    case "scvLedgerKeyContractInstance":
      state.lossy = true;
      return "ledger_key_contract_instance";
    case "scvLedgerKeyNonce":
      state.lossy = true;
      return `ledger_key_nonce:${v.nonceKey.nonce.toString()}`;
    case "scvExecutableTag":
      state.lossy = true;
      return `executable_tag:${xdrText(v.executableTag)}`;
    default: {
      // A variant newer than this decoder.
      state.lossy = true;
      return `unsupported:${String((v as { type?: unknown }).type)}`;
    }
  }
}

function mapToJson(entries: readonly xdr.ScMapEntry[], state: { lossy: boolean }): JsonValue {
  const keys: string[] = [];
  for (const { key } of entries) {
    if (key.type === "scvSymbol") keys.push(xdrText(key.sym));
    else if (key.type === "scvString") keys.push(xdrText(key.str));
    else break;
  }
  if (keys.length === entries.length && new Set(keys).size === keys.length) {
    const obj: { [key: string]: JsonValue } = {};
    entries.forEach((entry, i) => {
      // defineProperty: a "__proto__" key must stay an own property, not replace the prototype.
      Object.defineProperty(obj, keys[i] as string, { value: convert(entry.val, state), enumerable: true, writable: true, configurable: true });
    });
    return obj;
  }
  return entries.map((entry) => [convert(entry.key, state), convert(entry.val, state)]);
}
