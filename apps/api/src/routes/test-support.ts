/**
 * Test support for the dashboard route tests (routes/*.test.ts): a fake Authenticators over the test
 * kit's FakePrivyGateway, a minimal Fastify app (error handler + the modules under test) and small
 * request helpers. Not imported by production code.
 *
 * The fake dashboard authenticator maps `Authorization: Bearer <identity token>` (TestOwner.identityToken
 * or one issued with tc.privy.issueIdentityToken) to the DashboardUser the real one would produce: pat_
 * tokens get 403 pat_not_allowed, a missing header 401 unauthorized, an unknown token 401
 * invalid_identity_token. It keeps the route tests independent of http/auth.ts.
 */
import { isPeraError, PeraError } from "@pera/core";
import { getWallet, upsertUser } from "@pera/db";
import { PRIVY_ERROR } from "@pera/privy";
import Fastify, { type FastifyInstance, type FastifyRequest, type LightMyRequestResponse } from "fastify";
import type { AppContext } from "../context";
import { registerErrorHandler } from "../http/errors";
import type { Authenticators, DashboardUser, RegisterRoutes, RouteDeps } from "../http/types";
import type { Services } from "../services/types";
import { fakeServices, recordingEvents, type RecordingEvents, type ServiceOverrides, type TestContext } from "../testing";

const BEARER_RE = /^Bearer +(\S+) *$/i;

export function fakeAuthenticators(ctx: Pick<AppContext, "db" | "privy" | "clock">): Authenticators {
  return {
    async dashboard(req: FastifyRequest): Promise<DashboardUser> {
      const header = req.headers.authorization;
      const token = typeof header === "string" ? BEARER_RE.exec(header)?.[1] : undefined;
      if (!token) throw new PeraError("unauthorized", "Sign in first.");
      if (token.startsWith("pat_")) throw new PeraError("pat_not_allowed", "Agent tokens only work on /mcp.");
      let privyUserId: string;
      try {
        privyUserId = (await ctx.privy.verifyIdentityToken(token)).userId;
      } catch (e) {
        if (isPeraError(e) && e.code === PRIVY_ERROR.invalidIdentityToken) throw new PeraError("invalid_identity_token", "The identity token is invalid.");
        throw e;
      }
      const { user } = await upsertUser(ctx.db, { privyUserId, now: new Date(ctx.clock.now()) });
      const wallet = await getWallet(ctx.db, user.id);
      return { userId: user.id, privyUserId, wallet: wallet ? { address: wallet.address, privyWalletId: wallet.privyWalletId } : null };
    },
    async agent(): Promise<never> {
      throw new PeraError("token_invalid", "The dashboard route tests have no agent authentication.");
    },
  };
}

/** A Fastify app with the shared error handler and the given route modules, ready for inject(). */
export async function routeApp(deps: RouteDeps, ...modules: RegisterRoutes[]): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  registerErrorHandler(app, deps.ctx.log);
  for (const register of modules) await register(app, deps);
  await app.ready();
  return app;
}

export interface RouteHarness {
  app: FastifyInstance;
  deps: RouteDeps;
  /** The recording EventsService inside deps.services. */
  events: RecordingEvents;
}

/**
 * The modules over tc's context with fake authentication and fakeServices(overrides); events is a
 * recordingEvents() unless overridden. `ctx` replaces parts of the context (e.g. a wrapped Privy gateway).
 */
export async function routeHarness(
  tc: TestContext,
  modules: RegisterRoutes[],
  opts: { services?: ServiceOverrides; ctx?: Partial<AppContext> } = {},
): Promise<RouteHarness> {
  const events = recordingEvents({ clock: tc.clock });
  const ctx: AppContext = { ...tc.ctx, ...opts.ctx };
  const services: Services = fakeServices({ events, ...opts.services });
  const deps: RouteDeps = { ctx, services, auth: fakeAuthenticators(ctx) };
  return { app: await routeApp(deps, ...modules), deps, events };
}

export const bearer = (token: string): { authorization: string } => ({ authorization: `Bearer ${token}` });

/** A Privy user with a Stellar wallet in Privy but nothing in pera's database yet (before the first bootstrap). */
export function newPrivyUser(tc: TestContext): { privyUserId: string; identityToken: string; wallet: { id: string; address: string } } {
  const privyUserId = tc.privy.addUser();
  const wallet = tc.privy.createWallet(privyUserId);
  return { privyUserId, identityToken: tc.privy.issueIdentityToken(privyUserId), wallet };
}

/** The JSON body of an error response: { error: { code, message, details? } }. */
export function errorOf(res: LightMyRequestResponse): { code: string; message: string; details?: unknown } {
  return (res.json() as { error: { code: string; message: string; details?: unknown } }).error;
}
