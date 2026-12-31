/**
 * GET /v1/operations (plan 6.1, the history screen): every tool call the owner's assistants made,
 * denied ones included, newest first, with the transactions each one sent. Tool output stays out of
 * the list: an operation's result is summarised to its outcome, rule text, error or approval.
 */
import type { Tool, Verdict } from "@pera/core/types";
import { listChainTxsForOperations, listOperations, type ChainTx, type ChainTxStatus, type Operation, type OperationMode, type OperationStatus } from "@pera/db";
import { z } from "zod";
import { OperationsQuery } from "../http/schemas";
import type { RegisterRoutes } from "../http/types";
import { readState } from "../services/pipeline";
import { TOOLS } from "../tools";
import { chainTxExplorer } from "./route-helpers";

export interface OperationTxView {
  hash: string;
  /** e.g. payment, invoke, burn, mint. */
  kind: string;
  status: ChainTxStatus;
  network: string;
  explorer: string;
}

export interface ResultSummary {
  /** The ToolResult status the assistant received (succeeded, denied, failed, …). */
  status: string;
  /** Why the policy decided: the rule explanation of a denied or pending_approval result. */
  ruleText?: string;
  error?: { code: string; message: string };
  /** The note of an unknown outcome. */
  message?: string;
  approvalId?: string;
}

export interface OperationView {
  id: string;
  tool: Tool;
  /** What the call was, as on a card ("Pay 0.001 USDC to x402.pera.sh"); null when pera never got that far. */
  title: string | null;
  /** The assistant's reason for the call. */
  reason: string;
  verdict: Verdict | null;
  rule: string | null;
  mode: OperationMode | null;
  status: OperationStatus;
  createdAt: string;
  txHashes: OperationTxView[];
  /** null while the operation has no final result. */
  result: ResultSummary | null;
}

/** Only these fields of a stored ToolResult are shown; unknown or malformed results summarise to null. */
const StoredResult = z.object({
  status: z.string(),
  reason: z.string().optional(),
  message: z.string().optional(),
  error: z.object({ code: z.string(), message: z.string() }).optional(),
  approval_id: z.string().optional(),
});

export function summariseResult(result: unknown): ResultSummary | null {
  const parsed = StoredResult.safeParse(result);
  if (!parsed.success) return null;
  const r = parsed.data;
  return {
    status: r.status,
    ...(r.reason !== undefined && (r.status === "denied" || r.status === "pending_approval") ? { ruleText: r.reason } : {}),
    ...(r.error ? { error: { code: r.error.code, message: r.error.message } } : {}),
    ...(r.message !== undefined ? { message: r.message } : {}),
    ...(r.approval_id !== undefined ? { approvalId: r.approval_id } : {}),
  };
}

export const registerOperationsRoutes: RegisterRoutes = (app, { ctx, auth }) => {
  app.get("/v1/operations", async (req): Promise<{ items: OperationView[]; nextCursor: string | null }> => {
    const user = await auth.dashboard(req);
    const query = OperationsQuery.parse(req.query);
    const page = await listOperations(ctx.db, {
      userId: user.userId,
      ...(query.verdict ? { verdict: query.verdict } : {}),
      ...(query.cursor ? { cursor: query.cursor } : {}),
      ...(query.limit !== undefined ? { limit: query.limit } : {}),
    });
    // One query for the whole page's transactions.
    const txs = await listChainTxsForOperations(ctx.db, user.userId, page.items.map((op: Operation) => op.id));
    const items = page.items.map((op: Operation) => view(op, txs.get(op.id) ?? []));
    return { items, nextCursor: page.nextCursor };
  });
};

/** The card title of a call, calls without a card (auto mode) included. */
function titleOf(op: Operation): string | null {
  const { intent } = readState(op);
  if (intent === null) return null;
  try {
    return TOOLS[op.tool].cardTitle(intent);
  } catch {
    // An intent an older version stored: the history shows the tool's name instead.
    return null;
  }
}

function view(op: Operation, txs: readonly ChainTx[]): OperationView {
  return {
    id: op.id,
    tool: op.tool,
    title: titleOf(op),
    reason: op.reason,
    verdict: op.verdict,
    rule: op.rule,
    mode: op.mode,
    status: op.status,
    createdAt: op.createdAt,
    txHashes: txs.map((t) => ({ hash: t.hash, kind: t.kind, status: t.status, network: t.network, explorer: chainTxExplorer(t.network, t.hash) })),
    result: summariseResult(op.result),
  };
}
