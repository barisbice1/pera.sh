import { BASE_FEE_STROOPS, NETWORK_PASSPHRASE, PeraError, fromStroops, isGAddress } from "@pera/core";
import { Account, type Asset, Operation, TransactionBuilder } from "@stellar/stellar-sdk";
import { toAmount } from "./slippage";
import { validateClassicSwapXdr } from "./validate-classic";

/** Default validity of a classic swap tx, like a Soroswap XDR; the policy allows auto txs at most 5 minutes. */
export const CLASSIC_SWAP_TIMEOUT_SECONDS = 180;
const MAX_TIMEOUT_SECONDS = 300;
/** Stellar caps a payment path at 5 intermediate assets. */
const MAX_PATH_LENGTH = 5;

export interface PathPaymentTxParams {
  owner: string;
  /** The owner's current sequence number (as Horizon reports it); the tx uses sequence + 1. */
  sequence: string;
  sendAsset: Asset;
  /** Stroops of sendAsset, sent exactly. */
  sendAmount: string | bigint;
  destAsset: Asset;
  /** Minimum stroops of destAsset the owner accepts (computeDestMin). */
  destMin: string | bigint;
  path: Asset[];
  /** Prepend changeTrust(destAsset) because the owner has no trustline yet. */
  addTrustline: boolean;
  /** Base fee per operation in stroops (default 100). */
  baseFee?: string;
  timeoutSeconds?: number;
  /** Epoch ms used for maxTime (default Date.now()). */
  now?: number;
}

export interface UnsignedTx {
  /** Unsigned TransactionEnvelope, base64. */
  xdr: string;
  /** Transaction hash on testnet, hex: what the owner (or Privy) signs. */
  hashHex: string;
  /** Unix seconds after which the network rejects the tx. */
  maxTime: number;
}

/**
 * Classic fallback swap (plan 5.4, B path): [changeTrust(destAsset)] + pathPaymentStrictSend whose
 * destination is always the owner. No recipient parameter exists, so the output cannot land
 * anywhere else (D1.8f). Unsigned; pera holds no key.
 */
export function buildPathPaymentTx(p: PathPaymentTxParams): UnsignedTx {
  if (!isGAddress(p.owner)) throw new PeraError("swap_invalid_input", "owner must be a G… account");
  if (!/^[0-9]{1,19}$/.test(p.sequence)) throw new PeraError("swap_invalid_input", "sequence must be the account's integer sequence number");
  const sendAmount = toAmount(p.sendAmount, "sendAmount");
  const destMin = toAmount(p.destMin, "destMin");
  if (sendAmount <= 0n || destMin <= 0n) throw new PeraError("swap_invalid_amount", "sendAmount and destMin must be positive");
  if (p.sendAsset.equals(p.destAsset)) throw new PeraError("swap_same_asset", "sendAsset and destAsset are the same asset");
  if (p.path.length > MAX_PATH_LENGTH) throw new PeraError("swap_invalid_input", `a payment path has at most ${MAX_PATH_LENGTH} assets`);
  if (p.addTrustline && p.destAsset.isNative()) throw new PeraError("swap_invalid_input", "XLM needs no trustline");
  if (p.baseFee !== undefined && !/^[1-9][0-9]{0,9}$/.test(p.baseFee)) throw new PeraError("swap_invalid_input", "baseFee must be a positive integer in stroops");
  const timeout = p.timeoutSeconds ?? CLASSIC_SWAP_TIMEOUT_SECONDS;
  if (!Number.isInteger(timeout) || timeout <= 0 || timeout > MAX_TIMEOUT_SECONDS) {
    throw new PeraError("swap_invalid_input", `timeoutSeconds must be between 1 and ${MAX_TIMEOUT_SECONDS}`);
  }
  const maxTime = Math.floor((p.now ?? Date.now()) / 1000) + timeout;

  const builder = new TransactionBuilder(new Account(p.owner, p.sequence), {
    fee: p.baseFee ?? String(BASE_FEE_STROOPS),
    networkPassphrase: NETWORK_PASSPHRASE,
  });
  if (p.addTrustline) builder.addOperation(Operation.changeTrust({ asset: p.destAsset }));
  builder.addOperation(
    Operation.pathPaymentStrictSend({
      sendAsset: p.sendAsset,
      sendAmount: fromStroops(sendAmount),
      destination: p.owner,
      destAsset: p.destAsset,
      destMin: fromStroops(destMin),
      path: p.path,
    }),
  );
  const xdr = builder.setTimebounds(0, maxTime).build().toXdr();
  // Same check as for anything else the owner signs; the hash comes from the checked bytes.
  const check = validateClassicSwapXdr(xdr, { owner: p.owner });
  if (!check.ok) throw new PeraError("swap_internal", "built path payment failed its own validation", { details: { problems: check.problems } });
  return { xdr, hashHex: check.hashHex, maxTime };
}
