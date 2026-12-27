// The browser never signs a hash because the server says so. It works the hash out again from
// the thing itself and refuses on any difference (docs/architecture.md, plan 6.2).
import { grantRulesHash, type Policy } from "@pera/policy";

import type { Grant, OwnerTx, SigningRequest } from "./api";

export type OwnerTxKind = "trustline" | "grant" | "grant_clear" | "kill";

const pure = () => import("@pera/stellar/pure");

export class SigningRefused extends Error {}

export async function checkedHash(r: SigningRequest, owner: string): Promise<string> {
  const p = await pure();
  let hash: string;
  try {
    if (r.kind === "tx") hash = p.txHashHex(r.xdr);
    else if (r.kind === "message") hash = p.sep53HashHex(r.message);
    else {
      const info = p.inspectAuthPreimage(r.preimageXdr);
      if (info.address && info.address !== owner) throw new Error("this authorization belongs to another account");
      hash = info.hashHex;
    }
  } catch (e) {
    throw new SigningRefused(`Not signed: ${e instanceof Error ? e.message : "it could not be read"}.`);
  }
  if (hash !== r.hashHex.toLowerCase().replace(/^0x/, "")) throw new SigningRefused("Not signed: what arrived is not what pera said it would be.");
  return hash;
}

/** The page says which transaction it expects; the server is never asked. */
export async function checkedOwnerTx(tx: OwnerTx, owner: string, kind: OwnerTxKind, extra: { rulesHashHex?: string } = {}): Promise<string> {
  const p = await pure();
  const look = (recordPresent?: boolean) => p.inspectOwnerTx(tx.xdr, { owner, kind, hashHex: tx.hashHex, ...extra, ...(recordPresent === undefined ? {} : { recordPresent }) });
  let seen = look();
  // a kill has nothing to delete when the record never reached the chain
  if (!seen.ok && kind === "kill") seen = look(false);
  if (!seen.ok || !seen.hashHex) throw new SigningRefused(`Not signed: ${seen.problems[0]?.replace(/^[a-z_]+: /, "") ?? "the transaction is not the one expected"}.`);
  return seen.hashHex;
}

const same = (a: readonly string[], b: readonly string[]) => a.length === b.length && [...a].sort().join() === [...b].sort().join();
const sameMap = (a: Record<string, string>, b: Record<string, string>) => same(Object.entries(a).map(String), Object.entries(b).map(String));

/** The rules an auto grant would carry must be the ones on screen. Returns their hash, worked out here. */
export function checkedGrant(grant: Grant, want: { owner: string; signerId: string; days: number; tools: string[]; agents: number; policy: Policy }): string {
  const r = grant.rules;
  const p = want.policy;
  const wrong =
    r.wallet !== want.owner ? "they name another wallet"
    : r.signerId !== want.signerId ? "they name another signer"
    : !same(r.autoTools, want.tools) ? "they allow other tools"
    : r.agentTokenHashes.length !== want.agents ? "they name other assistants"
    : Date.parse(r.expiresAt) > Date.now() + want.days * 86_400_000 + 600_000 ? "they last longer"
    : !sameMap(r.perCall, p.perCall) || !sameMap(r.daily, p.daily) ? "they carry other caps"
    : !same(r.writeContracts, p.writeContracts) || !same(r.payDomains, p.payDomains) || !same(r.payPayees, p.payPayees) ? "they allow other places"
    : null;
  if (wrong) throw new SigningRefused(`Not signed: these are not the rules you chose, ${wrong}.`);
  return grantRulesHash(r);
}
