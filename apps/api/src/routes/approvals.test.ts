import { PeraError } from "@pera/core";
import { TEST_DB_TIMEOUT_MS } from "@pera/db/testing";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { ApprovalsService, ApprovalView } from "../services/types";
import { buildTestContext, type TestContext, type TestOwner } from "../testing";
import { registerApprovalsRoutes } from "./approvals";
import { bearer, errorOf, newPrivyUser, routeHarness, type RouteHarness } from "./test-support";

let tc: TestContext;
let h: RouteHarness;
let owner: TestOwner;

const ID = "0b6f3c1e-2a4d-4e8b-9c1f-1234567890ab";
const view = (over: Partial<ApprovalView> = {}): ApprovalView =>
  ({
    id: ID,
    operationId: "op-1",
    tool: "pay",
    status: "pending",
    step: 0,
    card: { title: "Pay 0.10 USDC" },
    signingRequests: [],
    signatureDeadline: null,
    expiresAt: "2026-12-14T12:10:00.000Z",
    createdAt: "2026-12-14T12:00:00.000Z",
    decidedAt: null,
    result: null,
    ...over,
  }) as ApprovalView;

const approvals = {
  list: vi.fn<ApprovalsService["list"]>(),
  get: vi.fn<ApprovalsService["get"]>(),
  prepare: vi.fn<ApprovalsService["prepare"]>(),
  submitSignatures: vi.fn<ApprovalsService["submitSignatures"]>(),
  reject: vi.fn<ApprovalsService["reject"]>(),
};

beforeAll(async () => {
  tc = await buildTestContext();
  h = await routeHarness(tc, [registerApprovalsRoutes], { services: { approvals } });
  owner = await tc.createOwner();
}, TEST_DB_TIMEOUT_MS);

afterAll(async () => {
  await h?.app.close();
  await tc?.close();
});

beforeEach(() => {
  for (const fn of Object.values(approvals)) fn.mockReset();
});

const call = (method: "GET" | "POST", url: string, payload?: unknown, token = owner.identityToken) =>
  h.app.inject({ method, url, headers: bearer(token), ...(payload === undefined ? {} : { payload: payload as object }) });

describe("authentication and wallet", () => {
  it("needs a signed-in owner with a wallet on every route", async () => {
    const routes: Array<["GET" | "POST", string]> = [
      ["GET", "/v1/approvals"],
      ["GET", `/v1/approvals/${ID}`],
      ["POST", `/v1/approvals/${ID}/prepare`],
      ["POST", `/v1/approvals/${ID}/signatures`],
      ["POST", `/v1/approvals/${ID}/reject`],
    ];
    const noWallet = newPrivyUser(tc).identityToken;
    for (const [method, url] of routes) {
      expect((await h.app.inject({ method, url })).statusCode, url).toBe(401);
      expect((await call(method, url, undefined, "pat_x")).statusCode, url).toBe(403);
      const res = await call(method, url, method === "POST" && url.endsWith("signatures") ? { signatures: ["00"] } : undefined, noWallet);
      expect(res.statusCode, url).toBe(409);
      expect(errorOf(res).code).toBe("wallet_missing");
    }
    for (const fn of Object.values(approvals)) expect(fn).not.toHaveBeenCalled();
  });
});

describe("GET /v1/approvals", () => {
  it("lists the owner's cards", async () => {
    approvals.list.mockResolvedValue([view()]);
    const res = await call("GET", "/v1/approvals");
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ items: [view()] });
    expect(approvals.list).toHaveBeenCalledWith(owner.userId, {});
  });

  it("filters by one or several statuses", async () => {
    approvals.list.mockResolvedValue([]);
    await call("GET", "/v1/approvals?status=pending");
    expect(approvals.list).toHaveBeenLastCalledWith(owner.userId, { status: ["pending"] });
    await call("GET", "/v1/approvals?status=pending,awaiting_signature");
    expect(approvals.list).toHaveBeenLastCalledWith(owner.userId, { status: ["pending", "awaiting_signature"] });
    await call("GET", "/v1/approvals?status=pending&status=expired");
    expect(approvals.list).toHaveBeenLastCalledWith(owner.userId, { status: ["pending", "expired"] });
    await call("GET", "/v1/approvals?status=");
    expect(approvals.list).toHaveBeenLastCalledWith(owner.userId, {});
  });

  it("refuses an unknown status", async () => {
    const res = await call("GET", "/v1/approvals?status=approved");
    expect(res.statusCode).toBe(400);
    expect(errorOf(res).code).toBe("invalid_request");
    expect(approvals.list).not.toHaveBeenCalled();
  });
});

describe("GET /v1/approvals/:id", () => {
  it("returns the card", async () => {
    approvals.get.mockResolvedValue(view());
    const res = await call("GET", `/v1/approvals/${ID}`);
    expect(res.json()).toEqual(view());
    expect(approvals.get).toHaveBeenCalledWith(owner.userId, ID);
  });

  it("answers 404 for a card the service does not find for this user", async () => {
    approvals.get.mockResolvedValue(null);
    const res = await call("GET", `/v1/approvals/${ID}`);
    expect(res.statusCode).toBe(404);
    expect(errorOf(res).code).toBe("approval_not_found");
  });

  it("refuses a malformed id", async () => {
    const res = await call("GET", "/v1/approvals/bad%20id");
    expect(res.statusCode).toBe(400);
    expect(approvals.get).not.toHaveBeenCalled();
  });
});

describe("POST /v1/approvals/:id/prepare", () => {
  it("returns the service's prepare result", async () => {
    const prepared = { approval: view({ status: "awaiting_signature" }), refreshed: false };
    approvals.prepare.mockResolvedValue(prepared);
    const res = await call("POST", `/v1/approvals/${ID}/prepare`);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual(prepared);
    expect(approvals.prepare).toHaveBeenCalledWith(owner.userId, ID);
  });

  it("passes service errors through with their status", async () => {
    approvals.prepare.mockRejectedValue(new PeraError("approval_state", "This card is already decided."));
    const res = await call("POST", `/v1/approvals/${ID}/prepare`);
    expect(res.statusCode).toBe(409);
    expect(errorOf(res)).toEqual({ code: "approval_state", message: "This card is already decided." });
  });
});

describe("POST /v1/approvals/:id/signatures", () => {
  it("hands the signatures to the service in order", async () => {
    approvals.submitSignatures.mockResolvedValue({ ...view({ status: "succeeded" }), next: false });
    const res = await call("POST", `/v1/approvals/${ID}/signatures`, { signatures: ["aa".repeat(64), "bb".repeat(64)] });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ status: "succeeded", next: false });
    expect(approvals.submitSignatures).toHaveBeenCalledWith(owner.userId, ID, ["aa".repeat(64), "bb".repeat(64)]);
  });

  it("validates the body", async () => {
    for (const payload of [{}, { signatures: [] }, { signatures: "aa" }, { signatures: [1] }, { signatures: ["aa"], hashes: ["00"] }]) {
      const res = await call("POST", `/v1/approvals/${ID}/signatures`, payload);
      expect(res.statusCode, JSON.stringify(payload)).toBe(400);
    }
    expect(approvals.submitSignatures).not.toHaveBeenCalled();
  });
});

describe("POST /v1/approvals/:id/reject", () => {
  it("rejects through the service", async () => {
    approvals.reject.mockResolvedValue(view({ status: "rejected" }));
    const res = await call("POST", `/v1/approvals/${ID}/reject`);
    expect(res.json()).toMatchObject({ status: "rejected" });
    expect(approvals.reject).toHaveBeenCalledWith(owner.userId, ID);
  });

  it("answers 404 when the service does not find the card for this user", async () => {
    approvals.reject.mockRejectedValue(new PeraError("approval_not_found", "No such approval."));
    expect((await call("POST", `/v1/approvals/${ID}/reject`)).statusCode).toBe(404);
  });
});

describe("user scoping", () => {
  it("always passes the signed-in user's id, never one from the request", async () => {
    const other = await tc.createOwner();
    approvals.get.mockResolvedValue(null);
    await call("GET", `/v1/approvals/${ID}?userId=${owner.userId}`, undefined, other.identityToken);
    expect(approvals.get).toHaveBeenCalledWith(other.userId, ID);
  });
});
