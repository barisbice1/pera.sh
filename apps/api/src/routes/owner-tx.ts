/**
 * Owner transactions the browser signs with the owner's own Privy wallet (plan 5.6, 6.2):
 *
 * - POST /v1/owner-tx/trustline builds the USDC trustline transaction.
 * - POST /v1/owner-tx/submit relays an owner-signed trustline, grant-clear or kill transaction.
 *
 * The relay is no general submit endpoint: it takes only a transaction that inspectOwnerTx recognises as
 * exactly what pera's builders produce for this owner. The signature must verify over the testnet hash
 * pera computes from the XDR; a hash is never taken from the request. Grant record transactions go
 * through POST /v1/grants/:id/record, which also checks the rules hash.
 */
import { isPeraError, PeraError } from "@pera/core";
import { stellarTxUrl } from "@pera/core/explorer";
import type { SubmitResult } from "@pera/stellar";
import { attachSignature, buildTrustlineTx, inspectOwnerTx, OWNER_TX_TIMEOUT_SEC, verifySignature, type OwnerTxKind } from "@pera/stellar/pure";
import { requireWallet } from "../http/auth";
import { OwnerTxSubmitBody } from "../http/schemas";
import type { RegisterRoutes } from "../http/types";

/** Owner transactions /v1/owner-tx/submit relays (grant records have their own route). */
type RelayedKind = Exclude<OwnerTxKind, "grant">;

/** The accepted shapes, in the order they are tried. A kill deletes pera.grant and bumps the sequence, or only bumps it when no record exists. */
const RELAYED: ReadonlyArray<{ kind: RelayedKind; recordPresent?: boolean }> = [
  { kind: "trustline" },
  { kind: "grant_clear" },
  { kind: "kill", recordPresent: true },
  { kind: "kill", recordPresent: false },
];

export interface UnsignedOwnerTx {
  kind: "trustline";
  xdr: string;
  /** Testnet transaction hash: what the owner signs (signRawHash). */
  hashHex: string;
  /** maxTime of the transaction: sign and submit before then. */
  validUntil: string;
}

export interface OwnerTxSubmitView {
  kind: RelayedKind;
  /** The chain outcome; HTTP 200 for each. unknown: it may still land, do not rebuild blindly. */
  status: "succeeded" | "failed" | "unknown";
  hash: string;
  ledger: number | null;
  /** null when the network refused the envelope (it is not on chain). */
  explorer: string | null;
  resultCode?: string;
  operationCodes?: string[];
}

const nowSeconds = (nowMs: number): number => Math.floor(nowMs / 1000);

/** Which pera-built owner transaction `envelopeXdr` is; PeraError("owner_tx_not_allowed") for anything else. */
export function recogniseOwnerTx(envelopeXdr: string, owner: string, nowSec: number): { kind: RelayedKind; hashHex: string } {
  const problems: Record<string, string[]> = {};
  for (const shape of RELAYED) {
    const inspection = inspectOwnerTx(envelopeXdr, { owner, nowSec, ...shape });
    if (inspection.hashHex === null) {
      // Not a transaction envelope at all; every shape would say the same.
      throw new PeraError("owner_tx_not_allowed", "xdr is not a base64 transaction envelope.", { details: { problems: { xdr: inspection.problems } } });
    }
    if (inspection.ok) return { kind: shape.kind, hashHex: inspection.hashHex };
    problems[shape.recordPresent === false ? "kill_bump_only" : shape.kind] = inspection.problems;
  }
  // A grant record has only one problem without a rules hash to compare: point it to its own route.
  const asGrant = inspectOwnerTx(envelopeXdr, { owner, nowSec, kind: "grant" });
  if (asGrant.problems.length === 1 && asGrant.problems[0]?.startsWith("missing_rules_hash")) {
    throw new PeraError("owner_tx_not_allowed", "Grant record transactions are submitted with POST /v1/grants/:id/record.");
  }
  throw new PeraError("owner_tx_not_allowed", "Only pera-built trustline, grant-clear and kill transactions of your wallet can be submitted here.", {
    details: { problems },
  });
}

function submitView(kind: RelayedKind, r: SubmitResult): OwnerTxSubmitView {
  const status = r.status === "success" ? "succeeded" : r.status;
  return {
    kind,
    status,
    hash: r.hash,
    ledger: r.ledger ?? null,
    explorer: r.rejected ? null : stellarTxUrl(r.hash),
    ...(r.resultCode ? { resultCode: r.resultCode } : {}),
    ...(r.operationCodes ? { operationCodes: [...r.operationCodes] } : {}),
  };
}

export const registerOwnerTxRoutes: RegisterRoutes = (app, { ctx, auth }) => {
  app.post("/v1/owner-tx/trustline", async (req): Promise<UnsignedOwnerTx> => {
    const owner = requireWallet(await auth.dashboard(req));
    let sequence: string;
    try {
      sequence = await ctx.stellar.accountSequence(owner.address);
    } catch (e) {
      if (isPeraError(e) && e.code === "account_not_found") {
        throw new PeraError("wallet_not_funded", "The account does not exist on testnet yet: fund it first (POST /v1/wallet/fund).");
      }
      throw e;
    }
    const nowSec = nowSeconds(ctx.clock.now());
    const tx = buildTrustlineTx({ owner: owner.address, sequence, nowSec });
    return { kind: "trustline", xdr: tx.xdr, hashHex: tx.hashHex, validUntil: new Date((nowSec + OWNER_TX_TIMEOUT_SEC) * 1000).toISOString() };
  });

  app.post("/v1/owner-tx/submit", async (req): Promise<OwnerTxSubmitView> => {
    const owner = requireWallet(await auth.dashboard(req));
    const body = OwnerTxSubmitBody.parse(req.body);
    const { kind, hashHex } = recogniseOwnerTx(body.xdr, owner.address, nowSeconds(ctx.clock.now()));
    if (!verifySignature(owner.address, hashHex, body.signature)) {
      throw new PeraError("bad_signature", "The signature is not your wallet's signature over this transaction's testnet hash.");
    }
    const signed = attachSignature(body.xdr, owner.address, body.signature);
    return submitView(kind, await ctx.stellar.submit(signed));
  });
};
