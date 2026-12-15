import { USDC, XLM_SAC } from "@pera/core/constants";
import { confirmBridgeDestination, createBridgeDestination, getLatestPolicy } from "@pera/db";
import { TEST_DB_TIMEOUT_MS } from "@pera/db/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { deploymentDefaultPolicy, loadPolicy } from "../services/loaders";
import { buildTestContext, TEST_NOW, type TestContext } from "../testing";
import { registerPolicyRoutes } from "./policy";
import { bearer, errorOf, newPrivyUser, routeHarness, type RouteHarness } from "./test-support";

let tc: TestContext;
let h: RouteHarness;

beforeAll(async () => {
  tc = await buildTestContext();
  h = await routeHarness(tc, [registerPolicyRoutes]);
}, TEST_DB_TIMEOUT_MS);

afterAll(async () => {
  await h?.app.close();
  await tc?.close();
});

const getPolicy = (token: string) => h.app.inject({ method: "GET", url: "/v1/policy", headers: bearer(token) });
const putPolicy = (token: string, payload: unknown) => h.app.inject({ method: "PUT", url: "/v1/policy", headers: bearer(token), payload: payload as object });

const body = () => ({
  version: 1,
  autoTools: ["pay"],
  perCall: { [USDC.sac]: "20000000", [XLM_SAC]: "100000000" },
  daily: { [USDC.sac]: "80000000", [XLM_SAC]: "1000000000" },
  writeContracts: [],
  payPayees: [],
  payDomains: ["demo.pera.test"],
});

async function confirmDestination(userId: string, evmAddress: string): Promise<void> {
  const pending = await createBridgeDestination(tc.db, { userId, evmAddress, message: "pera:test", now: new Date(TEST_NOW) });
  await confirmBridgeDestination(tc.db, { id: pending.id, userId, signature: "c2ln", now: new Date(TEST_NOW) });
}

describe("authentication", () => {
  it("needs a signed-in owner and refuses pat_ tokens", async () => {
    expect((await h.app.inject({ method: "GET", url: "/v1/policy" })).statusCode).toBe(401);
    expect((await h.app.inject({ method: "PUT", url: "/v1/policy", payload: body() })).statusCode).toBe(401);
    const pat = await putPolicy("pat_x", body());
    expect(pat.statusCode).toBe(403);
    expect(errorOf(pat).code).toBe("pat_not_allowed");
  });
});

describe("GET /v1/policy", () => {
  it("returns the deployment default as version 0 until the owner saves one", async () => {
    const owner = await tc.createOwner();
    const res = await getPolicy(owner.identityToken);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ version: 0, policy: deploymentDefaultPolicy(tc.ctx) });
  });
});

describe("PUT /v1/policy", () => {
  it("stores a new version each time and returns it", async () => {
    const owner = await tc.createOwner();
    const first = await putPolicy(owner.identityToken, body());
    expect(first.statusCode).toBe(200);
    expect(first.json()).toEqual({ version: 1, policy: { ...body(), bridgeDestination: null } });
    expect((await getPolicy(owner.identityToken)).json()).toEqual({ version: 1, policy: { ...body(), bridgeDestination: null } });

    const second = await putPolicy(owner.identityToken, { ...body(), autoTools: [] });
    expect(second.json()).toMatchObject({ version: 2, policy: { autoTools: [] } });
    expect(await loadPolicy(tc.ctx, owner.userId)).toEqual({ ...body(), autoTools: [], bridgeDestination: null });
  });

  it("normalises lists the way the pipeline reads them", async () => {
    const owner = await tc.createOwner();
    const res = await putPolicy(owner.identityToken, { ...body(), autoTools: ["sign", "pay", "sign"], payDomains: ["Demo.Pera.Test", "*.Example.com"] });
    expect(res.json().policy).toMatchObject({ autoTools: ["pay", "sign"], payDomains: ["*.example.com", "demo.pera.test"] });
  });

  it("never takes bridgeDestination from the body", async () => {
    const owner = await tc.createOwner();
    for (const bridgeDestination of [`0x${"12".repeat(20)}`, null]) {
      const res = await putPolicy(owner.identityToken, { ...body(), bridgeDestination });
      expect(res.statusCode).toBe(400);
      expect(errorOf(res).code).toBe("invalid_request");
      expect(JSON.stringify(errorOf(res).details)).toContain("bridgeDestination cannot be set here");
    }
    expect(await getLatestPolicy(tc.db, owner.userId)).toBeNull();
  });

  it("refuses unknown fields and broken caps without storing anything", async () => {
    const owner = await tc.createOwner();
    for (const payload of [
      { ...body(), autoMode: true },
      { ...body(), daily: { [USDC.sac]: "80000000" } },
      { ...body(), daily: { ...body().daily, [USDC.sac]: "1" } },
      { ...body(), version: 2 },
      { ...body(), perCall: { [USDC.sac]: "-1", [XLM_SAC]: "1" } },
      { ...body(), writeContracts: ["not-a-contract"] },
      { ...body(), autoTools: "pay" },
      [],
    ]) {
      const res = await putPolicy(owner.identityToken, payload);
      expect(res.statusCode, JSON.stringify(payload)).toBe(400);
      expect(errorOf(res).code).toBe("invalid_request");
    }
    expect(await getLatestPolicy(tc.db, owner.userId)).toBeNull();
  });

  it("shows the confirmed bridge destination while storing the rules without it", async () => {
    const owner = await tc.createOwner();
    const evmAddress = `0x${"ab".repeat(20)}`;
    await confirmDestination(owner.userId, evmAddress);
    const res = await putPolicy(owner.identityToken, body());
    expect(res.json()).toEqual({ version: 1, policy: { ...body(), bridgeDestination: evmAddress } });
    expect((await getPolicy(owner.identityToken)).json().policy.bridgeDestination).toBe(evmAddress);
    expect((await getLatestPolicy(tc.db, owner.userId))?.rules).toMatchObject({ bridgeDestination: null });
  });

  it("works before the wallet exists: the policy belongs to the user", async () => {
    const u = newPrivyUser(tc);
    expect((await putPolicy(u.identityToken, body())).json().version).toBe(1);
  });

  it("keeps each user's policy to themselves", async () => {
    const a = await tc.createOwner();
    const b = await tc.createOwner();
    await putPolicy(a.identityToken, body());
    expect((await getPolicy(b.identityToken)).json().version).toBe(0);
    expect((await putPolicy(b.identityToken, body())).json().version).toBe(1);
  });
});
