import { Asset, extractBaseAddress, StrKey, xdr } from "@stellar/stellar-sdk";
import type { OperationRecord, Transaction } from "@stellar/stellar-sdk";
import { toStroops } from "@pera/core/amount";
import type { DecodedOp, JsonValue } from "@pera/policy";
import { assetJson, sacId, trustLineJson } from "./assets";
import type { EffectsCollector } from "./collector";
import { hex } from "./scval";

type Details = { [key: string]: JsonValue };
export type ClassicRecord = Exclude<OperationRecord, { type: "invokeHostFunction" }>;

/** Ops whose value effects the operation itself does not bound (keyed by xdr OperationType name). */
const UNBOUNDED: Partial<Record<string, string>> = {
  manageSellOffer: "offers fill later at market prices, so the transaction does not bound their effects",
  manageBuyOffer: "offers fill later at market prices, so the transaction does not bound their effects",
  createPassiveSellOffer: "offers fill later at market prices, so the transaction does not bound their effects",
  liquidityPoolDeposit: "liquidity pool amounts depend on the pool's state",
  liquidityPoolWithdraw: "liquidity pool amounts depend on the pool's state",
  claimClaimableBalance: "the claimed amount is not part of the operation",
  clawback: "an issuer clawback",
  clawbackClaimableBalance: "an issuer clawback",
  allowTrust: "changes a trustline's authorization",
  setTrustLineFlags: "changes a trustline's authorization",
  beginSponsoringFutureReserves: "changes who pays reserves",
  endSponsoringFutureReserves: "changes who pays reserves",
  revokeSponsorship: "changes who pays reserves",
  accountMerge: "moves the account's whole XLM balance",
  inflation: "a retired operation with unknown effects",
};

/**
 * Decodes a classic operation into JSON details and static flows. Outflow: the op source (else
 * the transaction source) is the owner. Inflow: the destination is the owner and the source is
 * not; path payments count the destination side whenever it reaches the owner (classic swaps
 * pay the owner itself).
 */
export function decodeClassicOp(rec: ClassicRecord, xdrType: string, index: number, txSource: string, tx: Transaction, c: EffectsCollector): DecodedOp {
  const owner = c.owner;
  const source = rec.source === undefined ? null : extractBaseAddress(rec.source);
  const from = source ?? txSource;
  const label = `op ${index} (${xdrType})`;

  /** SDK classic amounts are 7-decimal strings. */
  const stroops = (dec: string): string | null => {
    try {
      return toStroops(dec).toString();
    } catch {
      c.uncertain(`${label}: unreadable amount "${dec}"`);
      return null;
    }
  };
  const outflow = (asset: string, amount: string | null, counterparty: string): void => {
    if (amount !== null) c.outflow({ asset, amount, counterparty, source: "classic_op", verifiedSac: true });
  };
  const inflow = (asset: string, amount: string | null, counterparty: string): void => {
    if (amount !== null) c.inflow({ asset, amount, counterparty, source: "classic_op", verifiedSac: true });
  };

  let details: Details;
  switch (rec.type) {
    case "createAccount": {
      const destination = extractBaseAddress(rec.destination);
      const startingBalance = stroops(rec.startingBalance);
      details = { destination, startingBalance };
      if (from === owner) outflow(sacId(Asset.native()), startingBalance, destination);
      else if (destination === owner) inflow(sacId(Asset.native()), startingBalance, from);
      break;
    }
    case "payment": {
      const destination = extractBaseAddress(rec.destination);
      const asset = assetJson(rec.asset);
      const amount = stroops(rec.amount);
      details = { destination, asset, amount };
      if (from === owner) outflow(asset.contractId, amount, destination);
      else if (destination === owner) inflow(asset.contractId, amount, from);
      break;
    }
    case "pathPaymentStrictSend": {
      const destination = extractBaseAddress(rec.destination);
      const sendAsset = assetJson(rec.sendAsset);
      const destAsset = assetJson(rec.destAsset);
      const sendAmount = stroops(rec.sendAmount);
      const destMin = stroops(rec.destMin);
      details = { sendAsset, sendAmount, destination, destAsset, destMin, path: rec.path.map(assetJson) };
      if (from === owner) outflow(sendAsset.contractId, sendAmount, destination);
      if (destination === owner) inflow(destAsset.contractId, destMin, from);
      break;
    }
    case "pathPaymentStrictReceive": {
      const destination = extractBaseAddress(rec.destination);
      const sendAsset = assetJson(rec.sendAsset);
      const destAsset = assetJson(rec.destAsset);
      const sendMax = stroops(rec.sendMax);
      const destAmount = stroops(rec.destAmount);
      details = { sendAsset, sendMax, destination, destAsset, destAmount, path: rec.path.map(assetJson) };
      if (from === owner) outflow(sendAsset.contractId, sendMax, destination);
      if (destination === owner) inflow(destAsset.contractId, destAmount, from);
      break;
    }
    case "createClaimableBalance": {
      const asset = assetJson(rec.asset);
      const amount = stroops(rec.amount);
      details = { asset, amount, claimants: rec.claimants.map((cl) => ({ destination: cl.destination, predicate: cl.predicate.toXdr("base64") })) };
      if (from === owner) outflow(asset.contractId, amount, claimableBalanceAddress(tx, index));
      break;
    }
    case "changeTrust":
      details = { asset: trustLineJson(rec.line), limit: stroops(rec.limit) };
      break;
    case "manageData": {
      const value = rec.value === undefined ? null : xdr.encodeBytes(rec.value, "base64");
      details = { name: rec.name, value };
      c.dataWrites.push({ name: rec.name, value });
      break;
    }
    case "bumpSequence":
      details = { bumpTo: rec.bumpTo };
      break;
    case "setOptions":
      details = setOptionsDetails(rec);
      break;
    case "extendFootprintTtl":
      details = { extendTo: rec.extendTo };
      break;
    case "restoreFootprint":
    case "inflation":
    case "endSponsoringFutureReserves":
      details = {};
      break;
    case "manageSellOffer":
      details = { selling: assetJson(rec.selling), buying: assetJson(rec.buying), amount: stroops(rec.amount), price: rec.price, offerId: rec.offerId };
      break;
    case "manageBuyOffer":
      details = { selling: assetJson(rec.selling), buying: assetJson(rec.buying), buyAmount: stroops(rec.buyAmount), price: rec.price, offerId: rec.offerId };
      break;
    case "createPassiveSellOffer":
      details = { selling: assetJson(rec.selling), buying: assetJson(rec.buying), amount: stroops(rec.amount), price: rec.price };
      break;
    case "liquidityPoolDeposit":
      details = { liquidityPoolId: rec.liquidityPoolId, maxAmountA: stroops(rec.maxAmountA), maxAmountB: stroops(rec.maxAmountB), minPrice: rec.minPrice, maxPrice: rec.maxPrice };
      break;
    case "liquidityPoolWithdraw":
      details = { liquidityPoolId: rec.liquidityPoolId, amount: stroops(rec.amount), minAmountA: stroops(rec.minAmountA), minAmountB: stroops(rec.minAmountB) };
      break;
    case "claimClaimableBalance":
    case "clawbackClaimableBalance":
      details = { balanceId: rec.balanceId };
      break;
    case "clawback":
      details = { asset: assetJson(rec.asset), amount: stroops(rec.amount), from: extractBaseAddress(rec.from) };
      break;
    case "allowTrust":
      details = { trustor: rec.trustor, assetCode: rec.assetCode, authorize: rec.authorize ?? null };
      break;
    case "setTrustLineFlags":
      details = {
        trustor: rec.trustor,
        asset: assetJson(rec.asset),
        flags: { authorized: rec.flags.authorized ?? null, authorizedToMaintainLiabilities: rec.flags.authorizedToMaintainLiabilities ?? null, clawbackEnabled: rec.flags.clawbackEnabled ?? null },
      };
      break;
    case "accountMerge":
      details = { destination: extractBaseAddress(rec.destination) };
      break;
    case "beginSponsoringFutureReserves":
      details = { sponsoredId: rec.sponsoredId };
      break;
    case "revokeAccountSponsorship":
      details = { target: "account", account: rec.account };
      break;
    case "revokeTrustlineSponsorship":
      details = { target: "trustline", account: rec.account, asset: rec.asset instanceof Asset ? assetJson(rec.asset) : { liquidityPoolId: rec.asset.getLiquidityPoolId() } };
      break;
    case "revokeOfferSponsorship":
      details = { target: "offer", seller: rec.seller, offerId: rec.offerId };
      break;
    case "revokeDataSponsorship":
      details = { target: "data", account: rec.account, name: rec.name };
      break;
    case "revokeClaimableBalanceSponsorship":
      details = { target: "claimableBalance", balanceId: rec.balanceId };
      break;
    case "revokeLiquidityPoolSponsorship":
      details = { target: "liquidityPool", liquidityPoolId: rec.liquidityPoolId };
      break;
    case "revokeSignerSponsorship":
      details = { target: "signer", account: rec.account, signer: signerJson(rec.signer) };
      break;
  }
  const reason = UNBOUNDED[xdrType];
  if (reason !== undefined) c.uncertain(`${label}: ${reason}`);
  return { index, type: xdrType, source, details };
}

function setOptionsDetails(rec: Extract<ClassicRecord, { type: "setOptions" }>): Details {
  const d: Details = {};
  if (rec.inflationDest !== undefined) d.inflationDest = rec.inflationDest;
  if (rec.clearFlags !== undefined) d.clearFlags = rec.clearFlags;
  if (rec.setFlags !== undefined) d.setFlags = rec.setFlags;
  if (rec.masterWeight !== undefined) d.masterWeight = rec.masterWeight;
  if (rec.lowThreshold !== undefined) d.lowThreshold = rec.lowThreshold;
  if (rec.medThreshold !== undefined) d.medThreshold = rec.medThreshold;
  if (rec.highThreshold !== undefined) d.highThreshold = rec.highThreshold;
  if (rec.homeDomain !== undefined) d.homeDomain = rec.homeDomain;
  if (rec.signer !== undefined) d.signer = { ...signerJson(rec.signer), weight: rec.signer.weight === undefined ? null : Number(rec.signer.weight) };
  return d;
}

type SignerLike = { ed25519PublicKey?: string; sha256Hash?: Uint8Array | string; preAuthTx?: Uint8Array | string; ed25519SignedPayload?: string };

function signerJson(s: SignerLike): Details {
  // setOptions gives raw bytes, revokeSignerSponsorship plain hex: both become 0x-hex.
  const bytes = (v: Uint8Array | string): string => (typeof v === "string" ? `0x${v}` : hex(v));
  if (s.ed25519PublicKey !== undefined) return { ed25519PublicKey: s.ed25519PublicKey };
  if (s.sha256Hash !== undefined) return { sha256Hash: bytes(s.sha256Hash) };
  if (s.preAuthTx !== undefined) return { preAuthTx: bytes(s.preAuthTx) };
  if (s.ed25519SignedPayload !== undefined) return { ed25519SignedPayload: s.ed25519SignedPayload };
  return {};
}

/** B… strkey of the balance a createClaimableBalance op would create (it is nobody's until claimed). */
function claimableBalanceAddress(tx: Transaction, index: number): string {
  try {
    // getClaimableBalanceId: hex of ClaimableBalanceId XDR (4-byte type, 32-byte hash); strkey wants type byte + hash.
    const id = xdr.decodeBytes(tx.getClaimableBalanceId(index), "hex");
    const raw = new Uint8Array(33);
    raw.set(id.subarray(4), 1);
    return StrKey.encodeClaimableBalance(raw);
  } catch {
    return "claimable_balance";
  }
}
