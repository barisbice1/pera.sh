import { PeraError } from "@pera/core";
import { TEST_DB_TIMEOUT_MS } from "@pera/db/testing";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { buildTestContext, type TestContext } from "../testing";
import { bearer, errorOf, newPrivyUser, routeHarness, type RouteHarness } from "./test-support";
import { registerWalletRoutes } from "./wallet";

let tc: TestContext;
let h: RouteHarness;

beforeAll(async () => {
  tc = await buildTestContext();
  h = await routeHarness(tc, [registerWalletRoutes]);
}, TEST_DB_TIMEOUT_MS);

afterAll(async () => {
  await h?.app.close();
  await tc?.close();
});

afterEach(() => {
  vi.restoreAllMocks();
});

const fund = (token?: string) => h.app.inject({ method: "POST", url: "/v1/wallet/fund", ...(token ? { headers: bearer(token) } : {}) });

describe("POST /v1/wallet/fund", () => {
  it("needs a signed-in owner with a wallet", async () => {
    const anonymous = await fund();
    expect(anonymous.statusCode).toBe(401);
    const noWallet = await fund(newPrivyUser(tc).identityToken);
    expect(noWallet.statusCode).toBe(409);
    expect(errorOf(noWallet).code).toBe("wallet_missing");
  });

  it("funds a new account, emits wallet.funded and returns fresh balances", async () => {
    const owner = await tc.createOwner({ fund: false });
    const res = await fund(owner.identityToken);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      address: owner.wallet.address,
      alreadyFunded: false,
      balances: { address: owner.wallet.address, exists: true, xlm: "100000000000" },
    });
    expect(tc.chain.xlmOf(owner.wallet.address)).toBe(100_000_000_000n);
    expect(h.events.ofType("wallet.funded", owner.userId).map((e) => e.payload)).toEqual([{ address: owner.wallet.address }]);
  });

  it("leaves a funded account alone and emits nothing", async () => {
    const owner = await tc.createOwner();
    const friendbot = vi.spyOn(tc.chain, "friendbot");
    const res = await fund(owner.identityToken);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ alreadyFunded: true, balances: { exists: true } });
    expect(friendbot).not.toHaveBeenCalled();
    expect(h.events.ofType("wallet.funded", owner.userId)).toEqual([]);
  });

  it("answers 502 when Friendbot fails, without an event", async () => {
    const owner = await tc.createOwner({ fund: false });
    vi.spyOn(tc.chain, "friendbot").mockRejectedValueOnce(new PeraError("friendbot_failed", "friendbot failed (500)"));
    const res = await fund(owner.identityToken);
    expect(res.statusCode).toBe(502);
    expect(errorOf(res).code).toBe("friendbot_failed");
    expect(h.events.ofType("wallet.funded", owner.userId)).toEqual([]);
  });

  it("answers 503 when Horizon cannot say whether the account exists", async () => {
    const owner = await tc.createOwner({ fund: false });
    vi.spyOn(tc.chain, "accountExists").mockRejectedValueOnce(new PeraError("horizon_error", "Horizon is down"));
    const res = await fund(owner.identityToken);
    expect(res.statusCode).toBe(503);
    expect(errorOf(res).code).toBe("horizon_error");
    expect(tc.chain.xlmOf(owner.wallet.address)).toBeNull();
  });
});
