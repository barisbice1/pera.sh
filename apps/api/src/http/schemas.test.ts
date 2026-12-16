import { USDC, XLM_SAC } from "@pera/core/constants";
import { TEST_DB_TIMEOUT_MS } from "@pera/db/testing";
import Fastify, { type FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { registerAgentTokensRoutes } from "../routes/agent-tokens";
import { registerApprovalsRoutes } from "../routes/approvals";
import { registerBridgeDestinationRoutes } from "../routes/bridge-destination";
import { registerGrantsRoutes } from "../routes/grants";
import { registerMeRoutes } from "../routes/me";
import { registerOperationsRoutes } from "../routes/operations";
import { registerOwnerTxRoutes } from "../routes/owner-tx";
import { registerPolicyRoutes } from "../routes/policy";
import { fakeAuthenticators } from "../routes/test-support";
import { registerWalletRoutes } from "../routes/wallet";
import { buildTestContext, fakeServices, type TestContext } from "../testing";
import { statusFor } from "./errors";
import {
  AgentTokenCreateBody,
  ApprovalSignaturesBody,
  ApprovalsQuery,
  BridgeDestinationBody,
  DASHBOARD_ROUTES,
  EvmAddress,
  GrantCreateBody,
  GrantHashParams,
  IdParams,
  OperationsQuery,
  OwnerTxSubmitBody,
  PolicyBody,
} from "./schemas";

const issuesOf = (r: { success: boolean; error?: { issues: { message: string; path: PropertyKey[] }[] } }) => r.error?.issues ?? [];

const policyBody = () => ({
  version: 1,
  autoTools: ["pay", "sign", "pay"],
  perCall: { [USDC.sac]: "10000000", [XLM_SAC]: "100000000" },
  daily: { [USDC.sac]: "50000000", [XLM_SAC]: "1000000000" },
  writeContracts: [],
  payPayees: [],
  payDomains: ["Demo.Pera.SH", "*.example.com"],
});

describe("PolicyBody", () => {
  it("parses every policy field and sets bridgeDestination to null", () => {
    expect(PolicyBody.parse(policyBody())).toEqual({
      ...policyBody(),
      autoTools: ["pay", "sign"],
      payDomains: ["*.example.com", "demo.pera.sh"],
      bridgeDestination: null,
    });
  });

  it("refuses bridgeDestination: only a confirmed registration sets it", () => {
    const r = PolicyBody.safeParse({ ...policyBody(), bridgeDestination: `0x${"1".repeat(40)}` });
    expect(r.success).toBe(false);
    expect(issuesOf(r).map((i) => i.message).join(" ")).toMatch(/bridgeDestination cannot be set here/);
  });

  it("refuses bridgeDestination even as null", () => {
    expect(PolicyBody.safeParse({ ...policyBody(), bridgeDestination: null }).success).toBe(false);
  });

  it("refuses unknown fields by name", () => {
    const r = PolicyBody.safeParse({ ...policyBody(), autoMode: true });
    expect(issuesOf(r).map((i) => i.message)).toContain("unknown field(s): autoMode");
  });

  it("keeps PolicySchema's cap rules", () => {
    const below = PolicyBody.safeParse({ ...policyBody(), daily: { ...policyBody().daily, [USDC.sac]: "1" } });
    expect(issuesOf(below).map((i) => i.message)).toContain("the daily cap is below the per-call cap");
    const mismatch = PolicyBody.safeParse({ ...policyBody(), daily: { [USDC.sac]: "50000000" } });
    expect(issuesOf(mismatch).map((i) => i.message)).toContain("perCall and daily must cap the same assets");
  });

  it("requires every field and version 1", () => {
    const { payDomains: _, ...missing } = policyBody();
    expect(PolicyBody.safeParse(missing).success).toBe(false);
    expect(PolicyBody.safeParse({ ...policyBody(), version: 2 }).success).toBe(false);
    expect(PolicyBody.safeParse({ ...policyBody(), autoTools: ["transfer"] }).success).toBe(false);
    expect(PolicyBody.safeParse({ ...policyBody(), payDomains: ["127.0.0.1"] }).success).toBe(false);
  });
});

describe("EvmAddress", () => {
  it("lower-cases a 0x + 40 hex address", () => {
    expect(EvmAddress.parse("0xAbCdEf0123456789aBcDeF0123456789AbCdEf01")).toBe("0xabcdef0123456789abcdef0123456789abcdef01");
  });

  it("refuses the zero address and malformed ones", () => {
    for (const a of [`0x${"0".repeat(40)}`, `0X${"1".repeat(40)}`, "0x1234", `${"1".repeat(42)}`, `0x${"g".repeat(40)}`, ` 0x${"1".repeat(40)}`]) {
      expect(EvmAddress.safeParse(a).success, a).toBe(false);
    }
    expect(BridgeDestinationBody.safeParse({ address: `0x${"1".repeat(40)}`, extra: 1 }).success).toBe(false);
  });
});

describe("GrantCreateBody", () => {
  it("takes days 1-30 or seconds, and de-duplicates the agent token ids", () => {
    expect(GrantCreateBody.parse({ days: 7, agentTokenIds: ["a", "b", "a"] })).toEqual({ days: 7, agentTokenIds: ["a", "b"] });
    expect(GrantCreateBody.parse({ seconds: 90, agentTokenIds: ["a"] })).toEqual({ seconds: 90, agentTokenIds: ["a"] });
    expect(GrantCreateBody.parse({ agentTokenIds: ["a"] })).toEqual({ agentTokenIds: ["a"] });
  });

  it("refuses out-of-range lengths, both units, and an empty or oversized token list", () => {
    for (const body of [
      { days: 0, agentTokenIds: ["a"] },
      { days: 31, agentTokenIds: ["a"] },
      { days: 1.5, agentTokenIds: ["a"] },
      { seconds: 0, agentTokenIds: ["a"] },
      { seconds: 30 * 86_400 + 1, agentTokenIds: ["a"] },
      { days: 1, seconds: 60, agentTokenIds: ["a"] },
      { days: 1, agentTokenIds: [] },
      { days: 1 },
      { days: 1, agentTokenIds: Array.from({ length: 21 }, (_, i) => `t${i}`) },
      { days: 1, agentTokenIds: ["../etc"] },
      { days: 1, agentTokenIds: ["a"], rules: {} },
    ]) {
      expect(GrantCreateBody.safeParse(body).success, JSON.stringify(body)).toBe(false);
    }
  });
});

describe("ApprovalsQuery", () => {
  it("accepts one status, a comma-separated list or a repeated parameter", () => {
    expect(ApprovalsQuery.parse({})).toEqual({});
    expect(ApprovalsQuery.parse({ status: "pending" })).toEqual({ status: ["pending"] });
    expect(ApprovalsQuery.parse({ status: "pending, awaiting_signature,pending" })).toEqual({ status: ["pending", "awaiting_signature"] });
    expect(ApprovalsQuery.parse({ status: ["pending", "expired"] })).toEqual({ status: ["pending", "expired"] });
    expect(ApprovalsQuery.parse({ status: "" })).toEqual({ status: [] });
  });

  it("names an unknown status", () => {
    const r = ApprovalsQuery.safeParse({ status: "pending,approved" });
    expect(issuesOf(r)[0]?.message).toMatch(/unknown status: approved/);
  });
});

describe("OperationsQuery", () => {
  it("coerces the limit and treats empty parameters as absent", () => {
    expect(OperationsQuery.parse({ limit: "25", verdict: "deny", cursor: "abc" })).toEqual({ limit: 25, verdict: "deny", cursor: "abc" });
    expect(OperationsQuery.parse({ limit: "", verdict: "", cursor: "" })).toEqual({});
  });

  it("refuses a bad verdict or limit", () => {
    for (const q of [{ verdict: "maybe" }, { limit: "0" }, { limit: "201" }, { limit: "ten" }, { limit: "2.5" }]) {
      expect(OperationsQuery.safeParse(q).success, JSON.stringify(q)).toBe(false);
    }
  });
});

describe("AgentTokenCreateBody", () => {
  it("trims the name and defaults the lifetime to 90 days", () => {
    expect(AgentTokenCreateBody.parse({ name: "  Claude Code  " })).toEqual({ name: "Claude Code", expiresInDays: 90 });
    expect(AgentTokenCreateBody.parse({ name: "Hermes", expiresInDays: 365 })).toEqual({ name: "Hermes", expiresInDays: 365 });
  });

  it("refuses empty, long or control-character names and lifetimes outside 1-365 days", () => {
    for (const body of [
      { name: "" },
      { name: "   " },
      { name: "x".repeat(101) },
      { name: "a\u0000b" },
      { name: "a\nb" },
      { name: "ok", expiresInDays: 0 },
      { name: "ok", expiresInDays: 366 },
      { name: "ok", expiresInDays: 1.5 },
      { name: "ok", expiresInDays: null },
      { name: "ok", scopes: ["pay"] },
    ]) {
      expect(AgentTokenCreateBody.safeParse(body).success, JSON.stringify(body)).toBe(false);
    }
  });
});

describe("params and small bodies", () => {
  it("IdParams takes UUID-like ids only", () => {
    expect(IdParams.parse({ id: "0b6f3c1e-2a4d-4e8b-9c1f-1234567890ab" }).id).toBe("0b6f3c1e-2a4d-4e8b-9c1f-1234567890ab");
    for (const id of ["", "a b", "../x", "x".repeat(101), "a;b"]) expect(IdParams.safeParse({ id }).success, id).toBe(false);
  });

  it("GrantHashParams lower-cases a 64-hex hash", () => {
    expect(GrantHashParams.parse({ hash: "AB".repeat(32) }).hash).toBe("ab".repeat(32));
    for (const hash of ["ab".repeat(31), "zz".repeat(32), `${"ab".repeat(32)}0`]) expect(GrantHashParams.safeParse({ hash }).success).toBe(false);
  });

  it("OwnerTxSubmitBody and ApprovalSignaturesBody are strict", () => {
    expect(OwnerTxSubmitBody.safeParse({ xdr: "AAAA", signature: "ab" }).success).toBe(true);
    expect(OwnerTxSubmitBody.safeParse({ xdr: "AAAA", signature: "ab", hashHex: "00" }).success).toBe(false);
    expect(OwnerTxSubmitBody.safeParse({ xdr: "", signature: "ab" }).success).toBe(false);
    expect(ApprovalSignaturesBody.safeParse({ signatures: ["ab"] }).success).toBe(true);
    expect(ApprovalSignaturesBody.safeParse({ signatures: [] }).success).toBe(false);
    expect(ApprovalSignaturesBody.safeParse({ signatures: [1] }).success).toBe(false);
    expect(ApprovalSignaturesBody.safeParse({ signatures: Array.from({ length: 17 }, () => "ab") }).success).toBe(false);
  });
});

describe("route error codes", () => {
  it("map to their HTTP status in http/errors.ts", () => {
    expect(statusFor("wallet_has_signers")).toBe(409);
    expect(statusFor("wallet_not_owned")).toBe(409);
    expect(statusFor("wallet_not_funded")).toBe(409);
    expect(statusFor("owner_tx_not_allowed")).toBe(400);
    expect(statusFor("bridge_destination_not_found")).toBe(404);
    expect(statusFor("friendbot_failed")).toBe(502);
    expect(statusFor("bad_signature")).toBe(400);
    expect(statusFor("invalid_xdr")).toBe(400);
    expect(statusFor("invalid_cursor")).toBe(400);
    expect(statusFor("too_many_agent_tokens")).toBe(409);
    expect(statusFor("batch_too_large")).toBe(400);
  });

  it("give tool and grant errors a client status instead of 500", () => {
    // grants.record throws the network's result code.
    for (const code of ["tx_bad_seq", "tx_too_late", "tx_failed", "tx_insufficient_balance", "tx_bad_auth"]) expect(statusFor(code)).toBe(409);
    expect(statusFor("submit_unknown")).toBe(504);
    // sign and write refusals stay 422 although they start with tx_.
    for (const code of ["tx_expired", "tx_not_assembled", "tx_auth_unsigned", "simulation_failed", "foreign_auth_required", "auth_entry_expired"]) expect(statusFor(code)).toBe(422);
    expect(statusFor("unknown_function")).toBe(400);
    expect(statusFor("swap_same_asset")).toBe(400);
    expect(statusFor("soroswap_no_route")).toBe(422);
    expect(statusFor("soroswap_quote_stale")).toBe(409);
    expect(statusFor("soroswap_rate_limited")).toBe(429);
    expect(statusFor("swap_xdr_rejected")).toBe(502);
    expect(statusFor("soroswap_timeout")).toBe(504);
    expect(statusFor("pay_timeout")).toBe(504);
    // Anything else stays a server error.
    expect(statusFor("something_broke")).toBe(500);
    expect(statusFor("tx_")).toBe(500);
  });
});

describe("DASHBOARD_ROUTES", () => {
  let tc: TestContext;
  let app: FastifyInstance;
  /** "METHOD path" of every route the modules register (Fastify's automatic HEAD routes left out). */
  const registered: string[] = [];

  beforeAll(async () => {
    tc = await buildTestContext();
    app = Fastify({ logger: false });
    app.addHook("onRoute", (route) => {
      for (const method of [route.method].flat()) if (method !== "HEAD") registered.push(`${method} ${route.url}`);
    });
    const deps = { ctx: tc.ctx, services: fakeServices(), auth: fakeAuthenticators(tc.ctx) };
    for (const register of [
      registerMeRoutes,
      registerWalletRoutes,
      registerOwnerTxRoutes,
      registerPolicyRoutes,
      registerBridgeDestinationRoutes,
      registerApprovalsRoutes,
      registerGrantsRoutes,
      registerAgentTokensRoutes,
      registerOperationsRoutes,
    ]) {
      await register(app, deps);
    }
    await app.ready();
  }, TEST_DB_TIMEOUT_MS);

  afterAll(async () => {
    await app?.close();
    await tc?.close();
  });

  it("lists each route once", () => {
    const keys = DASHBOARD_ROUTES.map((r) => `${r.method} ${r.path}`);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it("names exactly the routes the modules register", () => {
    expect([...registered].sort()).toEqual(DASHBOARD_ROUTES.map((r) => `${r.method} ${r.path}`).sort());
  });

  it("converts every request schema to JSON Schema for the OpenAPI document", () => {
    for (const r of DASHBOARD_ROUTES) {
      for (const schema of [r.params, r.query, r.body]) if (schema) expect(() => z.toJSONSchema(schema, { io: "input" }), `${r.method} ${r.path}`).not.toThrow();
    }
    const policy = z.toJSONSchema(PolicyBody, { io: "input" }) as { properties: Record<string, unknown>; additionalProperties: unknown };
    expect(Object.keys(policy.properties)).not.toContain("bridgeDestination");
    expect(policy.additionalProperties).toBe(false);
  });

  it("marks only the public grant route as unauthenticated", () => {
    expect(DASHBOARD_ROUTES.filter((r) => r.auth === "public").map((r) => r.path)).toEqual(["/v1/public/grants/:hash"]);
    expect(DASHBOARD_ROUTES.every((r) => (r.path.startsWith("/v1/public/") ? r.auth === "public" : r.auth === "dashboard"))).toBe(true);
  });
});
