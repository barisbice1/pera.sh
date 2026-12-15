// Adapted from pera-wallet@09cf7f73:apps/api/src/routes/approvals.ts
// Ported part: list, get, approve and reject routes scoped to the signed-in user. Changed: approval is
// prepare (rebuild and reserve) plus owner signatures; the logic lives in the approvals service.

/**
 * Approval cards (plan 5.5). The routes authenticate, validate and pass the signed-in owner's id to
 * deps.services.approvals, which scopes every lookup by that id: another user's card is a 404.
 */
import { PeraError } from "@pera/core";
import { requireWallet } from "../http/auth";
import { ApprovalSignaturesBody, ApprovalsQuery, IdParams } from "../http/schemas";
import type { RegisterRoutes } from "../http/types";
import type { ApprovalView, PrepareResult } from "../services/types";

export const registerApprovalsRoutes: RegisterRoutes = (app, { services, auth }) => {
  const owner = async (req: Parameters<typeof auth.dashboard>[0]) => requireWallet(await auth.dashboard(req));

  app.get("/v1/approvals", async (req): Promise<{ items: ApprovalView[] }> => {
    const { userId } = await owner(req);
    const { status } = ApprovalsQuery.parse(req.query);
    const items = await services.approvals.list(userId, status && status.length > 0 ? { status } : {});
    return { items };
  });

  app.get("/v1/approvals/:id", async (req): Promise<ApprovalView> => {
    const { userId } = await owner(req);
    const { id } = IdParams.parse(req.params);
    const approval = await services.approvals.get(userId, id);
    if (!approval) throw new PeraError("approval_not_found", "No such approval.");
    return approval;
  });

  app.post("/v1/approvals/:id/prepare", async (req): Promise<PrepareResult> => {
    const { userId } = await owner(req);
    const { id } = IdParams.parse(req.params);
    return services.approvals.prepare(userId, id);
  });

  app.post("/v1/approvals/:id/signatures", async (req): Promise<ApprovalView & { next: boolean }> => {
    const { userId } = await owner(req);
    const { id } = IdParams.parse(req.params);
    const { signatures } = ApprovalSignaturesBody.parse(req.body);
    return services.approvals.submitSignatures(userId, id, signatures);
  });

  app.post("/v1/approvals/:id/reject", async (req): Promise<ApprovalView> => {
    const { userId } = await owner(req);
    const { id } = IdParams.parse(req.params);
    return services.approvals.reject(userId, id);
  });
};
