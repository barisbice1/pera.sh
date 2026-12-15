import { PeraError } from "@pera/core";
import { USDC } from "@pera/core/constants";
import { stellarAccountUrl } from "@pera/core/explorer";
import { bootstrapUser, confirmBridgeDestination, createBridgeDestination, getWallet, getUserByPrivyId, insertPolicy } from "@pera/db";
import { TEST_DB_TIMEOUT_MS } from "@pera/db/testing";
import type { PrivyGateway, PrivyWallet } from "@pera/privy";
import { StrKey } from "@stellar/stellar-sdk";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { ApiEnv } from "../env";
import { deploymentDefaultPolicy } from "../services/loaders";
import type { GrantView } from "../services/types";
import { buildTestContext, TEST_NOW, type TestContext } from "../testing";
import { chooseBootstrapWallet, registerMeRoutes } from "./me";
import { bearer, errorOf, newPrivyUser, routeHarness, type RouteHarness } from "./test-support";

let tc: TestContext;
let h: RouteHarness;
const currentGrant = vi.fn(async (_userId: string): Promise<GrantView | null> => null);

beforeAll(async () => {
  tc = await buildTestContext();
  h = await routeHarness(tc, [registerMeRoutes], { services: { grants: { current: (userId: string) => currentGrant(userId) } } });
}, TEST_DB_TIMEOUT_MS);

afterAll(async () => {
  await h?.app.close();
  await tc?.close();
});

afterEach(() => {
  vi.restoreAllMocks();
  currentGrant.mockClear();
});

const bootstrap = (token: string) => h.app.inject({ method: "POST", url: "/v1/me/bootstrap", headers: bearer(token) });
const me = (token: string) => h.app.inject({ method: "GET", url: "/v1/me", headers: bearer(token) });

async function userIdOf(privyUserId: string): Promise<string> {
  const user = await getUserByPrivyId(tc.db, privyUserId);
  if (!user) throw new Error("user not created");
  return user.id;
}

describe("authentication", () => {
  it("refuses a missing token, a pat_ token and an invalid identity token on both routes", async () => {
    for (const url of ["/v1/me/bootstrap", "/v1/me"]) {
      const method = url.endsWith("bootstrap") ? "POST" : "GET";
      const none = await h.app.inject({ method, url });
      expect(none.statusCode).toBe(401);
      expect(errorOf(none).code).toBe("unauthorized");
      const pat = await h.app.inject({ method, url, headers: bearer("pat_abc") });
      expect(pat.statusCode).toBe(403);
      expect(errorOf(pat).code).toBe("pat_not_allowed");
      const bad = await h.app.inject({ method, url, headers: bearer("not-a-privy-token") });
      expect(bad.statusCode).toBe(401);
      expect(errorOf(bad).code).toBe("invalid_identity_token");
    }
  });
});

describe("POST /v1/me/bootstrap", () => {
  it("records the user's Stellar wallet and returns the wallet screen", async () => {
    const u = newPrivyUser(tc);
    const res = await bootstrap(u.identityToken);
    expect(res.statusCode).toBe(200);
    const body = res.json();
    const userId = await userIdOf(u.privyUserId);
    expect(body).toMatchObject({
      walletCreated: true,
      userId,
      network: "stellar:testnet",
      peraSignerId: tc.privy.signerId,
      wallet: { address: u.wallet.address, privyWalletId: u.wallet.id, explorer: stellarAccountUrl(u.wallet.address) },
      signers: [],
      peraSignerPresent: false,
      walletsByChain: { stellar: 1 },
      otherChainWallets: [],
      policy: { version: 0, policy: deploymentDefaultPolicy(tc.ctx) },
      grant: null,
      bridgeDestination: null,
      unavailable: {},
    });
    // Not funded yet: the account does not exist on chain.
    expect(body.balances).toMatchObject({ address: u.wallet.address, exists: false, xlm: "0" });
    expect(await getWallet(tc.db, userId)).toMatchObject({ address: u.wallet.address, privyWalletId: u.wallet.id });
    expect(currentGrant).toHaveBeenCalledWith(userId);
  });

  it("is idempotent: later calls report the stored wallet", async () => {
    const u = newPrivyUser(tc);
    expect((await bootstrap(u.identityToken)).json().walletCreated).toBe(true);
    const again = await bootstrap(u.identityToken);
    expect(again.statusCode).toBe(200);
    expect(again.json()).toMatchObject({ walletCreated: false, wallet: { address: u.wallet.address, privyWalletId: u.wallet.id } });
  });

  it("answers 409 wallet_missing when Privy has no Stellar wallet for the user", async () => {
    const privyUserId = tc.privy.addUser();
    const res = await bootstrap(tc.privy.issueIdentityToken(privyUserId));
    expect(res.statusCode).toBe(409);
    expect(errorOf(res).code).toBe("wallet_missing");

    tc.privy.createWallet(privyUserId, { chainType: "ethereum" });
    const onlyEvm = await bootstrap(tc.privy.issueIdentityToken(privyUserId));
    expect(onlyEvm.statusCode).toBe(409);
    expect(errorOf(onlyEvm).code).toBe("wallet_missing");
    expect(await getWallet(tc.db, await userIdOf(privyUserId))).toBeNull();
  });

  it("refuses a first wallet that already has additional signers", async () => {
    const u = newPrivyUser(tc);
    tc.privy.addSigner(u.wallet.id, "someone-elses-key-quorum");
    tc.privy.addSigner(u.wallet.id);
    const res = await bootstrap(u.identityToken);
    expect(res.statusCode).toBe(409);
    expect(errorOf(res)).toMatchObject({
      code: "wallet_has_signers",
      details: {
        walletId: u.wallet.id,
        signers: [
          { signerId: "someone-elses-key-quorum", isPera: false },
          { signerId: tc.privy.signerId, isPera: true },
        ],
      },
    });
    expect(await getWallet(tc.db, await userIdOf(u.privyUserId))).toBeNull();

    // Once the owner removes them, bootstrap goes through.
    tc.privy.removeSigners(u.wallet.id);
    expect((await bootstrap(u.identityToken)).json().walletCreated).toBe(true);
  });

  it("only reports signers added after the first bootstrap", async () => {
    const u = newPrivyUser(tc);
    await bootstrap(u.identityToken);
    tc.privy.addSigner(u.wallet.id);
    const res = await bootstrap(u.identityToken);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ walletCreated: false, signers: [{ signerId: tc.privy.signerId, policyIds: [], isPera: true }], peraSignerPresent: true });
  });

  it("refuses a wallet Privy does not confirm as owned by this user alone", async () => {
    const u = newPrivyUser(tc);
    const listed = await tc.privy.listWallets(u.privyUserId);
    for (const ownerUserId of [undefined, "did:privy:someone-else"]) {
      const wallets: PrivyWallet[] = listed.map(({ ownerUserId: _, ...w }) => (ownerUserId ? { ...w, ownerUserId } : w));
      const privy: PrivyGateway = {
        signerId: tc.privy.signerId,
        rawSignCount: 0,
        verifyIdentityToken: (t) => tc.privy.verifyIdentityToken(t),
        listWallets: async () => wallets,
        getWallet: (id) => tc.privy.getWallet(id),
        hasSigner: (id, s) => tc.privy.hasSigner(id, s),
        rawSign: (id, r) => tc.privy.rawSign(id, r),
      };
      const other = await routeHarness(tc, [registerMeRoutes], { ctx: { privy }, services: { grants: { current: async () => null } } });
      const res = await other.app.inject({ method: "POST", url: "/v1/me/bootstrap", headers: bearer(u.identityToken) });
      expect(res.statusCode).toBe(409);
      expect(errorOf(res)).toMatchObject({ code: "wallet_not_owned", details: { walletIds: [u.wallet.id] } });
      await other.app.close();
    }
    expect(await getWallet(tc.db, await userIdOf(u.privyUserId))).toBeNull();
  });

  it("answers 409 wallet_conflict when the wallet is linked to another user", async () => {
    const u = newPrivyUser(tc);
    await bootstrapUser(tc.db, { privyUserId: "did:privy:earlier-user", wallet: { address: u.wallet.address, privyWalletId: u.wallet.id }, now: new Date(TEST_NOW) });
    const res = await bootstrap(u.identityToken);
    expect(res.statusCode).toBe(409);
    expect(errorOf(res).code).toBe("wallet_conflict");
  });

  it("fails with 503 when Privy cannot list the wallets, and stores nothing", async () => {
    const u = newPrivyUser(tc);
    tc.privy.failNext("wallets.list", "unavailable");
    const res = await bootstrap(u.identityToken);
    expect(res.statusCode).toBe(503);
    expect(errorOf(res).code).toBe("privy_unavailable");
    expect(await getWallet(tc.db, await userIdOf(u.privyUserId))).toBeNull();
  });

  it("reports wallets on other chains and emits wallet.other_chain once per wallet", async () => {
    const u = newPrivyUser(tc);
    const evm = tc.privy.createWallet(u.privyUserId, { chainType: "ethereum" });
    const res = await bootstrap(u.identityToken);
    expect(res.statusCode).toBe(200);
    const userId = await userIdOf(u.privyUserId);
    expect(res.json()).toMatchObject({
      walletCreated: true,
      wallet: { address: u.wallet.address },
      walletsByChain: { stellar: 1, ethereum: 1 },
      otherChainWallets: [{ id: evm.id, chainType: "ethereum", address: evm.address }],
    });
    const emitted = () => h.events.ofType("wallet.other_chain", userId);
    expect(emitted().map((e) => e.payload)).toEqual([{ walletId: evm.id, chainType: "ethereum", address: evm.address }]);

    await bootstrap(u.identityToken);
    expect(emitted()).toHaveLength(1);

    const sol = tc.privy.createWallet(u.privyUserId, { chainType: "solana" });
    const third = await bootstrap(u.identityToken);
    expect(third.json().walletsByChain).toEqual({ stellar: 1, ethereum: 1, solana: 1 });
    expect(emitted().map((e) => e.payload.walletId)).toEqual([evm.id, sol.id]);

    // GET /v1/me lists them but never emits.
    const view = await me(u.identityToken);
    expect(view.json().otherChainWallets).toHaveLength(2);
    expect(emitted()).toHaveLength(2);
  });

  it("still answers when the event cannot be emitted", async () => {
    const u = newPrivyUser(tc);
    tc.privy.createWallet(u.privyUserId, { chainType: "ethereum" });
    vi.spyOn(h.events, "emit").mockRejectedValueOnce(new PeraError("db_unavailable", "down"));
    const res = await bootstrap(u.identityToken);
    expect(res.statusCode).toBe(200);
    expect(res.json().otherChainWallets).toHaveLength(1);
  });
});

describe("GET /v1/me", () => {
  it("shows a signed-in user without a wallet", async () => {
    const u = newPrivyUser(tc);
    const res = await me(u.identityToken);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      wallet: null,
      balances: null,
      signers: null,
      peraSignerPresent: null,
      walletsByChain: { stellar: 1 },
      policy: { version: 0 },
      grant: null,
      bridgeDestination: null,
      unavailable: {},
    });
  });

  it("returns balances with the Circle USDC SAC and the owner's trustlines", async () => {
    const owner = await tc.createOwner({ usdc: "50000000" });
    const res = await me(owner.identityToken);
    expect(res.statusCode).toBe(200);
    const { balances } = res.json();
    expect(balances).toMatchObject({ address: owner.wallet.address, exists: true, xlm: "100000000000" });
    expect(balances.classic).toEqual(expect.arrayContaining([expect.objectContaining({ code: "USDC", issuer: USDC.issuer, amount: "50000000" })]));
    expect(balances.tokens).toEqual([expect.objectContaining({ contract: USDC.sac, amount: "50000000" })]);
  });

  it("adds Soroswap's test USDC when SOROSWAP_USDC_ID is configured", async () => {
    const soroswapUsdc = StrKey.encodeContract(Buffer.alloc(32, 0x5a));
    const owner = await tc.createOwner();
    tc.chain.setTokenBalance(soroswapUsdc, owner.wallet.address, 1234n);
    const env: ApiEnv = { ...tc.ctx.env, SOROSWAP_USDC_ID: soroswapUsdc };
    const other = await routeHarness(tc, [registerMeRoutes], { ctx: { env }, services: { grants: { current: async () => null } } });
    const res = await other.app.inject({ method: "GET", url: "/v1/me", headers: bearer(owner.identityToken) });
    expect(res.json().balances.tokens).toEqual([expect.objectContaining({ contract: USDC.sac }), expect.objectContaining({ contract: soroswapUsdc, amount: "1234" })]);
    await other.app.close();
  });

  it("reads the signer list from Privy on every call", async () => {
    const owner = await tc.createOwner();
    expect((await me(owner.identityToken)).json()).toMatchObject({ signers: [], peraSignerPresent: false });
    tc.privy.addSigner(owner.wallet.privyWalletId, tc.privy.signerId, ["policy-1"]);
    expect((await me(owner.identityToken)).json()).toMatchObject({
      signers: [{ signerId: tc.privy.signerId, policyIds: ["policy-1"], isPera: true }],
      peraSignerPresent: true,
    });
    tc.privy.removeSigners(owner.wallet.privyWalletId);
    expect((await me(owner.identityToken)).json()).toMatchObject({ signers: [], peraSignerPresent: false });
  });

  it("shows the stored policy version, the grant and the confirmed bridge destination", async () => {
    const owner = await tc.createOwner();
    const policy = { ...deploymentDefaultPolicy(tc.ctx), autoTools: ["pay" as const] };
    await insertPolicy(tc.db, { userId: owner.userId, rules: policy, now: new Date(TEST_NOW) });
    const evmAddress = `0x${"ab".repeat(20)}`;
    const pending = await createBridgeDestination(tc.db, { userId: owner.userId, evmAddress, message: "pera:test", now: new Date(TEST_NOW) });
    await confirmBridgeDestination(tc.db, { id: pending.id, userId: owner.userId, signature: "c2ln", now: new Date(TEST_NOW) });
    const grant = { id: "grant-1", status: "active" } as GrantView;
    currentGrant.mockResolvedValueOnce(grant);

    const res = await me(owner.identityToken);
    expect(res.json()).toMatchObject({
      policy: { version: 1, policy: { ...policy, bridgeDestination: evmAddress } },
      grant,
      bridgeDestination: { evmAddress, confirmedAt: new Date(TEST_NOW).toISOString() },
    });
    expect(currentGrant).toHaveBeenCalledWith(owner.userId);
  });

  it("blanks only the section whose upstream failed", async () => {
    const owner = await tc.createOwner();
    tc.privy.failNext("wallets.get", "unavailable");
    const signersDown = (await me(owner.identityToken)).json();
    expect(signersDown).toMatchObject({ signers: null, peraSignerPresent: null, walletsByChain: { stellar: 1 }, unavailable: { signers: "privy_unavailable" } });
    expect(signersDown.balances).not.toBeNull();

    tc.privy.failNext("wallets.list", "unavailable");
    expect((await me(owner.identityToken)).json()).toMatchObject({ walletsByChain: null, otherChainWallets: null, signers: [], unavailable: { wallets: "privy_unavailable" } });

    vi.spyOn(tc.chain, "balances").mockRejectedValueOnce(new PeraError("horizon_error", "Horizon is down"));
    const balancesDown = await me(owner.identityToken);
    expect(balancesDown.statusCode).toBe(200);
    expect(balancesDown.json()).toMatchObject({ balances: null, signers: [], unavailable: { balances: "horizon_error" } });
  });

  it("treats an unexpected upstream exception as a server error", async () => {
    const owner = await tc.createOwner();
    vi.spyOn(tc.chain, "balances").mockRejectedValueOnce(new Error("bug"));
    const res = await me(owner.identityToken);
    expect(res.statusCode).toBe(500);
    expect(errorOf(res)).toEqual({ code: "internal", message: "Internal error." });
  });

  it("shows each user only their own wallet", async () => {
    const a = await tc.createOwner();
    const b = await tc.createOwner();
    expect((await me(a.identityToken)).json().wallet.address).toBe(a.wallet.address);
    expect((await me(b.identityToken)).json().wallet.address).toBe(b.wallet.address);
  });
});

describe("chooseBootstrapWallet", () => {
  const wallet = (over: Partial<PrivyWallet>): PrivyWallet => ({
    id: "w1",
    address: StrKey.encodeEd25519PublicKey(Buffer.alloc(32, 1)),
    chainType: "stellar",
    ownerUserId: "did:privy:u",
    additionalSigners: [],
    ...over,
  });

  it("prefers an owned Stellar wallet without signers", () => {
    const signed = wallet({ id: "w1", additionalSigners: [{ signerId: "x", overridePolicyIds: [] }] });
    const clean = wallet({ id: "w2" });
    expect(chooseBootstrapWallet([signed, clean], "did:privy:u", "pera").id).toBe("w2");
  });

  it("ignores wallets whose address is not a Stellar account", () => {
    expect(() => chooseBootstrapWallet([wallet({ address: "0x1234" })], "did:privy:u", "pera")).toThrow(expect.objectContaining({ code: "wallet_missing" }));
  });
});
