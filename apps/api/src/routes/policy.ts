/**
 * GET and PUT /v1/policy (plan 5.2). Every PUT stores a new version; the pipeline always reads the
 * latest. bridgeDestination is never taken from the body: it comes only from the owner's confirmed
 * SEP-53 registration (D1.8g), so the stored rules keep it null and the views fill it in.
 */
import { getConfirmedBridgeDestination, insertPolicy } from "@pera/db";
import type { Policy } from "@pera/policy";
import { PolicyBody } from "../http/schemas";
import type { RegisterRoutes } from "../http/types";
import { clockDate, loadPolicyView, type PolicyView } from "./route-helpers";

export const registerPolicyRoutes: RegisterRoutes = (app, { ctx, auth }) => {
  app.get("/v1/policy", async (req): Promise<PolicyView> => {
    const user = await auth.dashboard(req);
    return loadPolicyView(ctx, user.userId);
  });

  app.put("/v1/policy", async (req): Promise<PolicyView> => {
    const user = await auth.dashboard(req);
    const rules = PolicyBody.parse(req.body);
    const stored = await insertPolicy(ctx.db, { userId: user.userId, rules, now: clockDate(ctx) });
    const destination = await getConfirmedBridgeDestination(ctx.db, user.userId);
    const bridgeDestination = destination ? (destination.evmAddress.toLowerCase() as Policy["bridgeDestination"]) : null;
    // Answered from the row just inserted, so version and policy always belong together.
    return { version: stored.version, policy: { ...stored.rules, bridgeDestination } };
  });
};
