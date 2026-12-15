/**
 * Auto grants (plan 5.6, D2.9). The routes authenticate, validate and hand the signed-in owner to
 * deps.services.grants, which scopes every lookup by user. GET /v1/public/grants/:hash needs no
 * sign-in: anyone may fetch the rule JSON behind a pera.grant hash on chain and hash it again.
 */
import { PeraError } from "@pera/core";
import { stellarTxUrl } from "@pera/core/explorer";
import type { GrantRules } from "@pera/policy";
import { requireWallet } from "../http/auth";
import { GrantCreateBody, GrantHashParams, GrantRecordBody, IdParams } from "../http/schemas";
import type { RegisterRoutes } from "../http/types";
import type { GrantView } from "../services/types";

export interface PublicGrantView {
  rules: GrantRules;
  rulesHash: string;
  status: GrantView["status"];
  manageDataTx: string | null;
  /** Explorer link of the transaction that wrote the hash into pera.grant. */
  explorer: string | null;
}

/**
 * Seconds-long grants exist for local runs and tests only: without GRANT_MIN_SECONDS (production) the
 * field is refused, and with it the grant lasts at least that long.
 */
function checkSeconds(seconds: number | undefined, minSeconds: number | undefined): void {
  if (seconds === undefined) return;
  // The same code the grants service uses for a duration it refuses.
  if (minSeconds === undefined) throw new PeraError("invalid_grant_duration", "Grants are set in days (1-30); seconds are not accepted on this deployment.");
  if (seconds < minSeconds) throw new PeraError("invalid_grant_duration", `A grant lasts at least ${minSeconds} seconds on this deployment.`);
}

export const registerGrantsRoutes: RegisterRoutes = (app, { ctx, services, auth }) => {
  const owner = async (req: Parameters<typeof auth.dashboard>[0]) => requireWallet(await auth.dashboard(req));

  app.post("/v1/grants", async (req, reply) => {
    const user = await owner(req);
    const body = GrantCreateBody.parse(req.body);
    checkSeconds(body.seconds, ctx.env.GRANT_MIN_SECONDS);
    const created = await services.grants.create(user, {
      agentTokenIds: body.agentTokenIds,
      ...(body.days !== undefined ? { days: body.days } : {}),
      ...(body.seconds !== undefined ? { seconds: body.seconds } : {}),
    });
    return reply.status(201).send(created);
  });

  app.post("/v1/grants/:id/record", async (req): Promise<GrantView> => {
    const user = await owner(req);
    const { id } = IdParams.parse(req.params);
    const body = GrantRecordBody.parse(req.body);
    return services.grants.record(user, id, body);
  });

  app.post("/v1/grants/:id/activate", async (req): Promise<GrantView> => {
    const user = await owner(req);
    const { id } = IdParams.parse(req.params);
    return services.grants.activate(user, id);
  });

  app.post("/v1/grants/:id/kill", async (req) => {
    const user = await owner(req);
    const { id } = IdParams.parse(req.params);
    return services.grants.kill(user, id);
  });

  app.post("/v1/grants/:id/signer-removed", async (req): Promise<GrantView> => {
    const user = await owner(req);
    const { id } = IdParams.parse(req.params);
    return services.grants.signerRemoved(user, id);
  });

  app.post("/v1/grants/:id/signer-cleared", async (req) => {
    const user = await owner(req);
    const { id } = IdParams.parse(req.params);
    return services.grants.signerCleared(user, id);
  });

  // Needs no wallet: before bootstrap there is simply no grant.
  app.get("/v1/grants/current", async (req): Promise<{ grant: GrantView | null }> => {
    const user = await auth.dashboard(req);
    return { grant: await services.grants.current(user.userId) };
  });

  app.get("/v1/public/grants/:hash", async (req): Promise<PublicGrantView> => {
    const { hash } = GrantHashParams.parse(req.params);
    const found = await services.grants.publicByHash(hash);
    if (!found) throw new PeraError("grant_not_found", "No grant has this rules hash.");
    // Field by field: an unauthenticated route never passes through more than it means to.
    return {
      rules: found.rules,
      rulesHash: found.rulesHash,
      status: found.status,
      manageDataTx: found.manageDataTx,
      explorer: found.manageDataTx ? stellarTxUrl(found.manageDataTx) : null,
    };
  });
};
