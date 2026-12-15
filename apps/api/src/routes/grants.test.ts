import { PeraError } from "@pera/core";
import { stellarTxUrl } from "@pera/core/explorer";
import { TEST_DB_TIMEOUT_MS } from "@pera/db/testing";
import type { GrantRules } from "@pera/policy";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { ApiEnv } from "../env";
import type { GrantsService, GrantView } from "../services/types";
import { buildTestContext, type TestContext, type TestOwner } from "../testing";
import { registerGrantsRoutes } from "./grants";
import { bearer, errorOf, newPrivyUser, routeHarness, type RouteHarness } from "./test-support";

let tc: TestContext;
let h: RouteHarness;
let owner: TestOwner;

const ID = "5a1f0c2e-7b3d-4c9a-8e21-0123456789ab";
const HASH = "ab".repeat(32);
const TX_HASH = "cd".repeat(32);
const grant = (over: Partial<GrantView> = {}): GrantView =>
  ({ id: ID, status: "draft", endReason: null, rulesHash: HASH, signerId: "pera", expiresAt: "2026-12-21T12:00:00.000Z", ...over }) as GrantView;
const tx = { xdr: "AAAA", hashHex: TX_HASH };

const grants = {
  create: vi.fn<GrantsService["create"]>(),
  record: vi.fn<GrantsService["record"]>(),
  activate: vi.fn<GrantsService["activate"]>(),
  kill: vi.fn<GrantsService["kill"]>(),
  signerRemoved: vi.fn<GrantsService["signerRemoved"]>(),
  signerCleared: vi.fn<GrantsService["signerCleared"]>(),
  current: vi.fn<GrantsService["current"]>(),
  publicByHash: vi.fn<GrantsService["publicByHash"]>(),
};

beforeAll(async () => {
  tc = await buildTestContext();
  h = await routeHarness(tc, [registerGrantsRoutes], { services: { grants } });
  owner = await tc.createOwner();
}, TEST_DB_TIMEOUT_MS);

afterAll(async () => {
  await h?.app.close();
  await tc?.close();
});

beforeEach(() => {
  for (const fn of Object.values(grants)) fn.mockReset();
});

const call = (method: "GET" | "POST", url: string, payload?: unknown, token: string | null = owner.identityToken, app = h.app) =>
  app.inject({ method, url, ...(token ? { headers: bearer(token) } : {}), ...(payload === undefined ? {} : { payload: payload as object }) });

describe("authentication and wallet", () => {
  it("needs a signed-in owner with a wallet on the grant actions", async () => {
    const noWallet = newPrivyUser(tc).identityToken;
    const routes: Array<[string, unknown]> = [
      ["/v1/grants", { days: 7, agentTokenIds: ["t1"] }],
      [`/v1/grants/${ID}/record`, { xdr: "AAAA", signature: "00" }],
      [`/v1/grants/${ID}/activate`, undefined],
      [`/v1/grants/${ID}/kill`, undefined],
      [`/v1/grants/${ID}/signer-removed`, undefined],
      [`/v1/grants/${ID}/signer-cleared`, undefined],
    ];
    for (const [url, payload] of routes) {
      expect((await call("POST", url, payload, null)).statusCode, url).toBe(401);
      expect((await call("POST", url, payload, "pat_x")).statusCode, url).toBe(403);
      const res = await call("POST", url, payload, noWallet);
      expect(res.statusCode, url).toBe(409);
      expect(errorOf(res).code).toBe("wallet_missing");
    }
    expect((await call("GET", "/v1/grants/current", undefined, null)).statusCode).toBe(401);
    for (const fn of Object.values(grants)) expect(fn).not.toHaveBeenCalled();
  });
});

describe("POST /v1/grants", () => {
  it("drafts the grant through the service and answers 201", async () => {
    grants.create.mockResolvedValue({ grant: grant(), tx });
    const res = await call("POST", "/v1/grants", { days: 7, agentTokenIds: ["t1", "t2", "t1"] });
    expect(res.statusCode).toBe(201);
    expect(res.json()).toEqual({ grant: grant(), tx });
    expect(grants.create).toHaveBeenCalledWith(owner.wallet, { days: 7, agentTokenIds: ["t1", "t2"] });
  });

  it("leaves the default length to the service", async () => {
    grants.create.mockResolvedValue({ grant: grant(), tx });
    await call("POST", "/v1/grants", { agentTokenIds: ["t1"] });
    expect(grants.create).toHaveBeenCalledWith(owner.wallet, { agentTokenIds: ["t1"] });
  });

  it("validates the body", async () => {
    for (const payload of [
      { days: 0, agentTokenIds: ["t1"] },
      { days: 31, agentTokenIds: ["t1"] },
      { days: 1, seconds: 60, agentTokenIds: ["t1"] },
      { days: 1, agentTokenIds: [] },
      { days: 1 },
      { days: 1, agentTokenIds: ["t1"], rules: { autoTools: ["pay"] } },
    ]) {
      const res = await call("POST", "/v1/grants", payload);
      expect(res.statusCode, JSON.stringify(payload)).toBe(400);
      expect(errorOf(res).code).toBe("invalid_request");
    }
    expect(grants.create).not.toHaveBeenCalled();
  });

  it("takes seconds only at or above GRANT_MIN_SECONDS", async () => {
    grants.create.mockResolvedValue({ grant: grant(), tx });
    expect((await call("POST", "/v1/grants", { seconds: 1, agentTokenIds: ["t1"] })).statusCode).toBe(201);
    expect(grants.create).toHaveBeenCalledWith(owner.wallet, { seconds: 1, agentTokenIds: ["t1"] });

    const strict = await routeHarness(tc, [registerGrantsRoutes], { services: { grants }, ctx: { env: { ...tc.ctx.env, GRANT_MIN_SECONDS: 60 } as ApiEnv } });
    const short = await call("POST", "/v1/grants", { seconds: 59, agentTokenIds: ["t1"] }, owner.identityToken, strict.app);
    expect(short.statusCode).toBe(400);
    expect(errorOf(short)).toMatchObject({ code: "invalid_grant_duration", message: expect.stringContaining("60 seconds") });
    await strict.app.close();
  });

  it("refuses seconds where GRANT_MIN_SECONDS is unset (production)", async () => {
    const { GRANT_MIN_SECONDS: _, ...env } = tc.ctx.env;
    const prod = await routeHarness(tc, [registerGrantsRoutes], { services: { grants }, ctx: { env: env as ApiEnv } });
    const res = await call("POST", "/v1/grants", { seconds: 3600, agentTokenIds: ["t1"] }, owner.identityToken, prod.app);
    expect(res.statusCode).toBe(400);
    expect(errorOf(res).message).toMatch(/days/);
    expect(grants.create).not.toHaveBeenCalled();
    grants.create.mockResolvedValue({ grant: grant(), tx });
    expect((await call("POST", "/v1/grants", { days: 1, agentTokenIds: ["t1"] }, owner.identityToken, prod.app)).statusCode).toBe(201);
    await prod.app.close();
  });
});

describe("grant actions", () => {
  it("records the signed grant transaction", async () => {
    grants.record.mockResolvedValue(grant({ status: "recorded" }));
    const res = await call("POST", `/v1/grants/${ID}/record`, { xdr: "AAAA", signature: "ab".repeat(64) });
    expect(res.json()).toMatchObject({ status: "recorded" });
    expect(grants.record).toHaveBeenCalledWith(owner.wallet, ID, { xdr: "AAAA", signature: "ab".repeat(64) });
    for (const payload of [{ xdr: "AAAA" }, { xdr: "AAAA", signature: "00", hashHex: TX_HASH }]) {
      expect((await call("POST", `/v1/grants/${ID}/record`, payload)).statusCode).toBe(400);
    }
    expect(grants.record).toHaveBeenCalledTimes(1);
  });

  it("activates, kills and ends the grant through the service", async () => {
    grants.activate.mockResolvedValue(grant({ status: "active" }));
    grants.kill.mockResolvedValue({ grant: grant({ status: "ended", endReason: "kill_switch" }), tx: { ...tx, bumpTo: "123" } });
    grants.signerRemoved.mockResolvedValue(grant({ status: "ended", endReason: "removed_by_owner" }));
    grants.signerCleared.mockResolvedValue({ grant: grant({ status: "ended", endReason: "expired" }), tx: null });

    expect((await call("POST", `/v1/grants/${ID}/activate`)).json()).toMatchObject({ status: "active" });
    expect((await call("POST", `/v1/grants/${ID}/kill`)).json()).toMatchObject({ grant: { endReason: "kill_switch" }, tx: { bumpTo: "123" } });
    expect((await call("POST", `/v1/grants/${ID}/signer-removed`)).json()).toMatchObject({ endReason: "removed_by_owner" });
    expect((await call("POST", `/v1/grants/${ID}/signer-cleared`)).json()).toMatchObject({ grant: { endReason: "expired" }, tx: null });
    for (const fn of [grants.activate, grants.kill, grants.signerRemoved, grants.signerCleared]) expect(fn).toHaveBeenCalledWith(owner.wallet, ID);
  });

  it("passes service errors through with their status", async () => {
    grants.activate.mockRejectedValue(new PeraError("grant_state", "The grant is not recorded yet."));
    expect((await call("POST", `/v1/grants/${ID}/activate`)).statusCode).toBe(409);
    grants.kill.mockRejectedValue(new PeraError("grant_not_found", "No such grant."));
    expect((await call("POST", `/v1/grants/${ID}/kill`)).statusCode).toBe(404);
  });

  it("refuses a malformed id", async () => {
    expect((await call("POST", "/v1/grants/bad%20id/activate")).statusCode).toBe(400);
    expect(grants.activate).not.toHaveBeenCalled();
  });
});

describe("GET /v1/grants/current", () => {
  it("returns the current grant or null, without needing a wallet", async () => {
    grants.current.mockResolvedValue(grant({ status: "active" }));
    expect((await call("GET", "/v1/grants/current")).json()).toEqual({ grant: grant({ status: "active" }) });
    expect(grants.current).toHaveBeenCalledWith(owner.userId);

    grants.current.mockResolvedValue(null);
    const u = newPrivyUser(tc);
    expect((await call("GET", "/v1/grants/current", undefined, u.identityToken)).json()).toEqual({ grant: null });
  });
});

describe("GET /v1/public/grants/:hash", () => {
  const rules = { version: 1, wallet: "G…", agentTokenHashes: [] } as unknown as GrantRules;

  it("needs no sign-in and returns the rule JSON with an explorer link", async () => {
    grants.publicByHash.mockResolvedValue({ rules, rulesHash: HASH, status: "active", manageDataTx: TX_HASH });
    const res = await call("GET", `/v1/public/grants/${HASH.toUpperCase()}`, undefined, null);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ rules, rulesHash: HASH, status: "active", manageDataTx: TX_HASH, explorer: stellarTxUrl(TX_HASH) });
    expect(grants.publicByHash).toHaveBeenCalledWith(HASH);
  });

  it("passes on nothing beyond the public fields", async () => {
    const found = { rules, rulesHash: HASH, status: "draft" as const, manageDataTx: null, userId: "u-1", signature: "secret-ish" };
    grants.publicByHash.mockResolvedValue(found);
    expect((await call("GET", `/v1/public/grants/${HASH}`, undefined, null)).json()).toEqual({ rules, rulesHash: HASH, status: "draft", manageDataTx: null, explorer: null });
  });

  it("answers 404 for an unknown hash and 400 for a malformed one", async () => {
    grants.publicByHash.mockResolvedValue(null);
    const unknown = await call("GET", `/v1/public/grants/${HASH}`, undefined, null);
    expect(unknown.statusCode).toBe(404);
    expect(errorOf(unknown).code).toBe("grant_not_found");
    expect((await call("GET", "/v1/public/grants/abc", undefined, null)).statusCode).toBe(400);
    expect(grants.publicByHash).toHaveBeenCalledTimes(1);
  });
});
