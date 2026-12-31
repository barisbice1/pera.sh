// The dashboard's side of docs/openapi.json.
import type { GrantRules, Policy, PolicyInput, RequestFacts, RuleCode } from "@pera/policy";

import { API_URL } from "./config";

export type Tool = "sign" | "write" | "swap" | "bridge" | "pay";
export type ApprovalStatus = "pending" | "preparing" | "awaiting_signature" | "submitting" | "succeeded" | "failed" | "unknown" | "denied" | "rejected" | "expired";

export type SigningRequest =
  | { kind: "tx"; xdr: string; hashHex: string }
  | { kind: "auth_entry"; preimageXdr: string; hashHex: string; validUntilLedger: number; entryXdr?: string }
  | { kind: "message"; message: string; hashHex: string };

export interface Card {
  tool: Tool;
  title: string;
  reason: string;
  rule: RuleCode;
  ruleText: string;
  steps: string[];
  items: Array<{ label: string; value: string; href?: string }>;
  warnings: string[];
  facts: RequestFacts;
  outflows: Record<string, string>;
  recipients: string[];
  createdAt: string;
}

export interface ToolResult {
  status: string;
  tx_hashes?: string[];
  explorer?: string[];
  result?: unknown;
  error?: { code: string; message: string };
}

export interface Approval {
  id: string;
  operationId: string;
  tool: Tool;
  /** The name you gave the assistant that asks. */
  assistant?: string | null;
  status: ApprovalStatus;
  step: number;
  card: Card;
  signingRequests: SigningRequest[];
  signatureDeadline: string | null;
  expiresAt: string;
  createdAt: string;
  decidedAt: string | null;
  result: ToolResult | null;
}

export interface Operation {
  id: string;
  tool: Tool;
  title?: string | null;
  reason: string;
  verdict: "ask" | "allow" | "deny";
  rule: RuleCode;
  mode: "ask" | "auto" | null;
  status: string;
  createdAt: string;
  txHashes: Array<{ hash: string; kind: string; status: string; network: string; explorer: string }>;
  result: { status?: string; ruleText?: string; explorer?: string[]; error?: { message?: string } } | null;
}

export interface Grant {
  id: string;
  status: "draft" | "recorded" | "active" | "ended";
  endReason: string | null;
  rules: GrantRules;
  rulesHash: string;
  signerId: string;
  expiresAt: string;
  manageDataTx: string | null;
  createdAt: string;
  recordedAt: string | null;
  activatedAt: string | null;
  endedAt: string | null;
  explorer: string | null;
}

export interface OwnerTx {
  xdr: string;
  hashHex: string;
}

export interface AgentToken {
  id: string;
  name: string;
  createdAt: string;
  expiresAt: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
  status: "active" | "revoked" | "expired";
}

export interface CreatedToken {
  id: string;
  token: string;
  name: string;
  expiresAt: string;
  commands: { mcpUrl: string };
  tryPrompt: string | null;
}

export interface Me {
  userId: string;
  peraSignerId: string;
  peraSignerPresent: boolean;
  wallet: { address: string; explorer: string };
  balances: { exists: boolean; xlm: string; classic: Array<{ asset: string; code: string; issuer: string | null; amount: string }>; tokens: Array<{ contract: string; amount: string | null; symbol?: string }> } | null;
  policy: { version: number; policy: Policy } | null;
  grant: Grant | null;
  bridgeDestination: { evmAddress: string; confirmedAt: string } | null;
  otherChainWallets: unknown[];
  unavailable: Record<string, string>;
}

export interface StreamEvent {
  id: string;
  type: string;
  ts: string;
  payload: Record<string, unknown>;
}

export class ApiError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status: number,
    readonly details?: unknown,
  ) {
    super(message);
  }
}

export type TokenSource = () => Promise<string | null>;

export function createApi(token: TokenSource) {
  async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
    const t = await token();
    let res: Response;
    try {
      res = await fetch(API_URL + path, {
        method,
        credentials: "omit",
        headers: { ...(t ? { Authorization: `Bearer ${t}` } : {}), ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch {
      throw new ApiError("network", "pera cannot be reached right now. Check your connection and try again.", 0);
    }
    const json = (await res.json().catch(() => null)) as { error?: { code: string; message: string; details?: unknown } } | null;
    if (!res.ok) throw new ApiError(json?.error?.code ?? "http_error", json?.error?.message ?? `The request failed (${res.status}).`, res.status, json?.error?.details);
    return json as T;
  }
  const id = encodeURIComponent;
  return {
    bootstrap: () => call<Me>("POST", "/v1/me/bootstrap"),
    me: () => call<Me>("GET", "/v1/me"),
    fund: () => call<{ alreadyFunded: boolean }>("POST", "/v1/wallet/fund"),
    trustline: () => call<OwnerTx>("POST", "/v1/owner-tx/trustline"),
    submitOwnerTx: (b: { xdr: string; signature: string }) => call<{ hash: string; explorer: string; status: string }>("POST", "/v1/owner-tx/submit", b),
    putPolicy: (p: Omit<PolicyInput, "bridgeDestination">) => call<{ version: number; policy: Policy }>("PUT", "/v1/policy", p),
    bridgeStart: (address: string) => call<{ evmAddress: string; message: string; hashHex: string }>("POST", "/v1/bridge-destination", { address }),
    bridgeConfirm: (address: string, signature: string) => call<{ evmAddress: string }>("POST", "/v1/bridge-destination/confirm", { address, signature }),
    approvals: (status?: string) => call<{ items: Approval[] }>("GET", `/v1/approvals${status ? `?status=${id(status)}` : ""}`),
    approval: (a: string) => call<Approval>("GET", `/v1/approvals/${id(a)}`),
    prepare: (a: string) => call<{ approval: Approval; refreshed: boolean }>("POST", `/v1/approvals/${id(a)}/prepare`),
    sign: (a: string, signatures: string[]) => call<Approval & { next: boolean }>("POST", `/v1/approvals/${id(a)}/signatures`, { signatures }),
    reject: (a: string) => call<Approval>("POST", `/v1/approvals/${id(a)}/reject`),
    grant: () => call<{ grant: Grant | null }>("GET", "/v1/grants/current"),
    grantDraft: (days: number, agentTokenIds: string[]) => call<{ grant: Grant; tx: OwnerTx }>("POST", "/v1/grants", { days, agentTokenIds }),
    grantRecord: (g: string, b: { xdr: string; signature: string }) => call<Grant>("POST", `/v1/grants/${id(g)}/record`, b),
    grantActivate: (g: string) => call<Grant>("POST", `/v1/grants/${id(g)}/activate`),
    grantKill: (g: string) => call<{ grant: Grant; tx: OwnerTx | null }>("POST", `/v1/grants/${id(g)}/kill`),
    grantSignerRemoved: (g: string) => call<Grant>("POST", `/v1/grants/${id(g)}/signer-removed`),
    grantSignerCleared: (g: string) => call<{ grant: Grant; tx: OwnerTx | null }>("POST", `/v1/grants/${id(g)}/signer-cleared`),
    tokens: () => call<{ items: AgentToken[] }>("GET", "/v1/agent-tokens"),
    tokenCreate: (name: string, expiresInDays: number) => call<CreatedToken>("POST", "/v1/agent-tokens", { name, expiresInDays }),
    tokenRevoke: (t: string) => call<unknown>("DELETE", `/v1/agent-tokens/${id(t)}`),
    operations: (q: { verdict?: string; cursor?: string; limit?: number }) => {
      const s = new URLSearchParams(Object.entries(q).flatMap(([k, v]) => (v === undefined ? [] : [[k, String(v)]])));
      return call<{ items: Operation[]; nextCursor: string | null }>("GET", `/v1/operations?${s}`);
    },
    eventTicket: () => call<{ ticket: string }>("POST", "/v1/events/ticket"),
  };
}

export type Api = ReturnType<typeof createApi>;
