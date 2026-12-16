/**
 * Shared pieces of the caps, pay, decoder and access cases: the owner approving a card the way the
 * dashboard does, a classic XLM payment an assistant would bring to sign, and the dashboard route list.
 */
import { expect } from "vitest";
import { dashboard, type HttpReply, type TestOwner, type World } from "./harness";
import { Account, Asset, Networks, Operation, TransactionBuilder } from "./b2-sdk";

/** The dashboard REST surface the routes register (plan 6.1). */
export { DASHBOARD_ROUTES, type RouteSpec } from "@pera/api/contract";

/** One signing request of a card as GET /v1/approvals/:id returns it. */
export interface CardRequest {
  kind: string;
  hashHex: string;
}

/** The fields of an approval view these cases read. */
export interface Card {
  id: string;
  operationId: string;
  status: string;
  signingRequests: CardRequest[];
  result: { status: string; rule?: string; reason?: string; tx_hashes?: string[] } | null;
}

/** The body of a 2xx reply as T; anything else fails the test with the status and the API's error code. */
export function body<T>(reply: HttpReply, what: string): T {
  expect(reply.status, `${what}: ${reply.error ? `${reply.error.code}: ${reply.error.message}` : "unexpected status"}`).toBeGreaterThanOrEqual(200);
  expect(reply.status, `${what}: ${reply.error ? `${reply.error.code}: ${reply.error.message}` : "unexpected status"}`).toBeLessThan(300);
  return reply.body as T;
}

export const describeReply = (r: HttpReply): string => `HTTP ${r.status}${r.error ? ` ${r.error.code}` : ""}`;

/** GET /v1/approvals/:id as the owner. */
export async function cardOf(w: World, owner: TestOwner, approvalId: string): Promise<Card> {
  return body<Card>(await dashboard(w, owner, "GET", `/v1/approvals/${approvalId}`), "GET /v1/approvals/:id");
}

export interface Approved {
  /** POST /v1/approvals/:id/prepare. */
  prepare: HttpReply;
  /** Every POST /v1/approvals/:id/signatures, in order (one per step). */
  signatures: HttpReply[];
  /** The card once the owner is done (or once prepare refused). */
  card: Card | null;
}

/**
 * The owner approves a card in the dashboard: POST prepare, sign each signing request's hash with their
 * own wallet (the browser's signRawHash), POST the signatures, and again while the reply says next.
 * Stops at the first reply that is not a 2xx or has nothing to sign.
 */
export async function approveCard(w: World, owner: TestOwner, approvalId: string): Promise<Approved> {
  const prepare = await dashboard(w, owner, "POST", `/v1/approvals/${approvalId}/prepare`);
  const signatures: HttpReply[] = [];
  if (prepare.status !== 200) return { prepare, signatures, card: null };
  let requests = (prepare.body as { approval: Card }).approval.signingRequests;
  for (let step = 0; step < 4 && requests.length > 0; step++) {
    const reply = await dashboard(w, owner, "POST", `/v1/approvals/${approvalId}/signatures`, { signatures: requests.map((r) => owner.sign(r.hashHex)) });
    signatures.push(reply);
    const view = reply.body as (Card & { next?: boolean }) | null;
    if (reply.status !== 200 || view?.next !== true) break;
    requests = view.signingRequests;
  }
  return { prepare, signatures, card: await cardOf(w, owner, approvalId) };
}

/**
 * An XLM payment from the owner as an assistant would build it for the sign tool: `sequence` is the
 * account's current sequence (the envelope uses sequence + 1), fee 100 stroops, valid until maxTime.
 */
export function xlmPaymentXdr(p: { owner: string; sequence: bigint; destination: string; amount: string; maxTime: number }): string {
  return new TransactionBuilder(new Account(p.owner, p.sequence.toString()), { fee: "100", networkPassphrase: Networks.TESTNET, timebounds: { minTime: 0, maxTime: p.maxTime } })
    .addOperation(Operation.payment({ destination: p.destination, asset: Asset.native(), amount: p.amount }))
    .build()
    .toXDR();
}
