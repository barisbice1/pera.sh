// Adapted from pera-wallet@09cf7f73:packages/core/src/stellar.ts
// Taken: getBalances. Changed: every trustline is listed, amounts are stroop strings, SEP-41 token
// balances come from a read-only balance(id) simulation.
import { Address, Asset, NotFoundError, scValToNative } from "@stellar/stellar-sdk";
import { NETWORK_PASSPHRASE, toStroops } from "@pera/core";
import { PeraError, errorMessage } from "@pera/core/errors";
import { assertAccountId, assertContractId } from "../pure/validate";
import { getHorizon } from "./clients";
import { readContract } from "./simulate";

export interface ClassicBalance {
  /** Stellar Asset Contract id of the asset on testnet (the key the effects decoder uses). */
  asset: string;
  code: string;
  /** null for native XLM. */
  issuer: string | null;
  /** Stroops, base-10. */
  amount: string;
  /** Trustline limit in stroops; absent for XLM. */
  limit?: string;
}

export interface TokenBalance {
  contract: string;
  /** balance(id) in the token's smallest unit, base-10; null when the read failed. */
  amount: string | null;
  decimals?: number;
  symbol?: string;
  error?: string;
}

export interface Balances {
  address: string;
  exists: boolean;
  /** Native balance in stroops ("0" when the account does not exist). */
  xlm: string;
  /** XLM first, then every asset trustline Horizon reports. */
  classic: ClassicBalance[];
  /** One entry per requested SEP-41 token contract, in request order. */
  tokens: TokenBalance[];
}

function isNotFound(err: unknown): boolean {
  const e = err as { response?: { status?: number } } | undefined;
  return err instanceof NotFoundError || e?.response?.status === 404;
}

async function tokenBalance(contract: string, holder: string): Promise<TokenBalance> {
  try {
    const raw = scValToNative(await readContract(contract, "balance", [new Address(holder).toScVal()]));
    const [decimals, symbol] = await Promise.all([
      readContract(contract, "decimals").then((v) => Number(scValToNative(v)), () => undefined),
      readContract(contract, "symbol").then((v) => String(scValToNative(v)), () => undefined),
    ]);
    return {
      contract,
      amount: BigInt(raw).toString(),
      ...(decimals === undefined || !Number.isInteger(decimals) ? {} : { decimals }),
      ...(symbol === undefined ? {} : { symbol }),
    };
  } catch (e) {
    return { contract, amount: null, error: errorMessage(e).slice(0, 300) };
  }
}

/**
 * XLM and trustlines from Horizon, plus SEP-41 balances (balance(id) simulated) for `tokens`.
 * A token read failure is reported on that token, not thrown.
 */
export async function getBalances(address: string, opts: { tokens?: string[] } = {}): Promise<Balances> {
  assertAccountId(address, "address");
  const tokens = opts.tokens ?? [];
  tokens.forEach((t, i) => assertContractId(t, `tokens[${i}]`));
  const tokenReads = Promise.all(tokens.map((t) => tokenBalance(t, address)));

  let exists = true;
  let xlm = "0";
  const classic: ClassicBalance[] = [];
  try {
    const account = await getHorizon().loadAccount(address);
    for (const b of account.balances) {
      if (b.asset_type === "native") {
        xlm = toStroops(b.balance).toString();
        classic.unshift({ asset: Asset.native().contractId(NETWORK_PASSPHRASE), code: "XLM", issuer: null, amount: xlm });
      } else if (b.asset_type === "credit_alphanum4" || b.asset_type === "credit_alphanum12") {
        classic.push({
          asset: new Asset(b.asset_code, b.asset_issuer).contractId(NETWORK_PASSPHRASE),
          code: b.asset_code,
          issuer: b.asset_issuer,
          amount: toStroops(b.balance).toString(),
          limit: toStroops(b.limit).toString(),
        });
      }
    }
  } catch (e) {
    if (!isNotFound(e)) {
      await tokenReads.catch(() => undefined);
      throw new PeraError("horizon_error", `cannot load account ${address}: ${errorMessage(e)}`, { cause: e });
    }
    exists = false;
  }
  return { address, exists, xlm, classic, tokens: await tokenReads };
}
