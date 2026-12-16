import fc from "fast-check";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { TEST_DB_TIMEOUT_MS, openTestDb, rejection, seedOperation, seedUser } from "../../testing";
import type { Db } from "../client";
import { sqlState } from "../rows";
import {
  APPROVAL_STATUSES,
  APPROVAL_TRANSITIONS,
  APPROVAL_TTL_MS,
  countPendingApprovals,
  createApproval,
  getApproval,
  getApprovalByOperation,
  listApprovals,
  listApprovalsPastSignatureDeadline,
  listExpiredApprovals,
  listIdleApprovals,
  listInFlightApprovals,
  MAX_PENDING_APPROVALS,
  signatureDeadline,
  TERMINAL_APPROVAL_STATUSES,
  transitionApproval,
  type Approval,
  type ApprovalStatus,
} from "./approvals";

let db: Db;
beforeAll(async () => {
  db = await openTestDb();
}, TEST_DB_TIMEOUT_MS);
afterAll(async () => {
  await db.close();
});

const T0 = new Date("2026-12-13T10:00:00.000Z");
const at = (ms: number) => new Date(T0.getTime() + ms);
const card = { tool: "pay", amount: "100000", asset: "USDC", to: "G…", reason: "weather" };

async function openCard(userId: string, opts: { now?: Date; expiresAt?: Date; maxPending?: number | null } = {}): Promise<Approval> {
  const op = await seedOperation(db, { userId });
  return createApproval(db, { userId, operationId: op.id, card, now: opts.now ?? T0, expiresAt: opts.expiresAt, maxPending: opts.maxPending });
}

describe("createApproval", () => {
  it("opens a pending card that expires after 30 minutes", async () => {
    const { user } = await seedUser(db);
    const a = await openCard(user.id);
    expect(a).toMatchObject({
      userId: user.id,
      status: "pending",
      step: 0,
      card,
      signing: null,
      signatureDeadline: null,
      decidedAt: null,
      createdAt: T0.toISOString(),
      expiresAt: at(APPROVAL_TTL_MS).toISOString(),
    });
    expect(await getApproval(db, user.id, a.id)).toEqual(a);
    expect(await getApprovalByOperation(db, user.id, a.operationId)).toEqual(a);
  });

  it("allows one approval per operation, of the same user", async () => {
    const { user } = await seedUser(db);
    const { user: other } = await seedUser(db);
    const op = await seedOperation(db, { userId: user.id });
    await createApproval(db, { userId: user.id, operationId: op.id, card });
    expect(sqlState(await rejection(createApproval(db, { userId: user.id, operationId: op.id, card })))).toBe("23505");
    const op2 = await seedOperation(db, { userId: user.id });
    expect(sqlState(await rejection(createApproval(db, { userId: other.id, operationId: op2.id, card })))).toBe("23503");
  });

  it("denies the 11th open approval (too_many_pending) but not expired or finished ones", async () => {
    const { user } = await seedUser(db);
    const cards: Approval[] = [];
    for (let i = 0; i < MAX_PENDING_APPROVALS; i++) cards.push(await openCard(user.id));
    expect(await countPendingApprovals(db, user.id, T0)).toBe(10);
    await expect(openCard(user.id)).rejects.toMatchObject({ code: "too_many_pending", details: { open: 10, max: 10 } });

    await transitionApproval(db, { id: cards[0]!.id, userId: user.id, from: ["pending"], to: "rejected" });
    expect(await countPendingApprovals(db, user.id, T0)).toBe(9);
    await openCard(user.id);
    await expect(openCard(user.id)).rejects.toMatchObject({ code: "too_many_pending" });

    // Cards past expires_at stop counting even before the expiry job marks them.
    expect(await countPendingApprovals(db, user.id, at(APPROVAL_TTL_MS))).toBe(0);
    await openCard(user.id, { now: at(APPROVAL_TTL_MS) });
    expect((await openCard(user.id, { maxPending: null })).status).toBe("pending");
  });

  it("enforces the limit for concurrent requests", async () => {
    const { user } = await seedUser(db);
    const results = await Promise.allSettled(Array.from({ length: 12 }, () => openCard(user.id)));
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(10);
    expect(results.filter((r) => r.status === "rejected").map((r) => (r as PromiseRejectedResult).reason.code)).toEqual(["too_many_pending", "too_many_pending"]);
  });
});

describe("transitionApproval", () => {
  it("walks a two-step approval to succeeded", async () => {
    const { user } = await seedUser(db);
    const a = await openCard(user.id);
    const t = (from: ApprovalStatus[], to: ApprovalStatus, patch = {}, ms = 0) =>
      transitionApproval(db, { id: a.id, userId: user.id, from, to, patch, now: at(ms) });

    expect(await t(["pending"], "preparing", {}, 1)).toMatchObject({ status: "preparing", updatedAt: at(1).toISOString() });
    const deadline = signatureDeadline(at(2), at(180_000));
    const signing = [{ kind: "tx", xdr: "AAAA", hash: "ab".repeat(32) }];
    expect(await t(["preparing"], "awaiting_signature", { signing, signatureDeadline: deadline }, 2)).toMatchObject({
      status: "awaiting_signature",
      signing,
      signatureDeadline: deadline.toISOString(),
    });
    expect(await t(["awaiting_signature"], "submitting", { signing: null }, 3)).toMatchObject({ status: "submitting", signing: null });
    expect(await t(["submitting"], "awaiting_signature", { step: 1, signing }, 4)).toMatchObject({ status: "awaiting_signature", step: 1 });
    await t(["awaiting_signature"], "submitting", {}, 5);
    const done = await t(["submitting"], "succeeded", {}, 6);
    expect(done).toMatchObject({ status: "succeeded", step: 1, decidedAt: at(6).toISOString() });
  });

  it("returns null when the status moved on (compare and set) or the approval is another user's", async () => {
    const { user } = await seedUser(db);
    const { user: other } = await seedUser(db);
    const a = await openCard(user.id);
    expect(await transitionApproval(db, { id: a.id, userId: other.id, from: ["pending"], to: "rejected" })).toBeNull();
    const [first, second] = await Promise.all([
      transitionApproval(db, { id: a.id, userId: user.id, from: ["pending"], to: "preparing" }),
      transitionApproval(db, { id: a.id, userId: user.id, from: ["pending"], to: "rejected" }),
    ]);
    expect([first?.status, second?.status].filter(Boolean)).toHaveLength(1);
    expect(await getApproval(db, other.id, a.id)).toBeNull();
  });

  it("with signingHash, moves only while the parked request is the one with that hash", async () => {
    const { user } = await seedUser(db);
    const a = await openCard(user.id);
    expect(await transitionApproval(db, { id: a.id, userId: user.id, from: ["pending"], to: "preparing", signingHash: "ab".repeat(32) })).toBeNull();
    await transitionApproval(db, { id: a.id, userId: user.id, from: ["pending"], to: "preparing" });
    const request = { kind: "tx", hashHex: "AB".repeat(32), xdr: "AAAA" };
    await transitionApproval(db, { id: a.id, userId: user.id, from: ["preparing"], to: "awaiting_signature", patch: { signing: [request] } });
    expect(await transitionApproval(db, { id: a.id, userId: user.id, from: ["awaiting_signature"], to: "submitting", signingHash: "cd".repeat(32) })).toBeNull();
    expect((await getApproval(db, user.id, a.id))?.status).toBe("awaiting_signature");
    expect(await transitionApproval(db, { id: a.id, userId: user.id, from: ["awaiting_signature"], to: "submitting", signingHash: "ab".repeat(32) })).toMatchObject({
      status: "submitting",
      signing: [request],
    });
  });

  it("throws for transitions the state machine does not have", async () => {
    const { user } = await seedUser(db);
    const a = await openCard(user.id);
    await expect(transitionApproval(db, { id: a.id, userId: user.id, from: ["pending"], to: "succeeded" })).rejects.toMatchObject({
      code: "invalid_approval_transition",
    });
    await expect(transitionApproval(db, { id: a.id, userId: user.id, from: ["pending", "submitting"], to: "rejected" })).rejects.toMatchObject({
      code: "invalid_approval_transition",
    });
    await expect(transitionApproval(db, { id: a.id, userId: user.id, from: [], to: "rejected" })).rejects.toMatchObject({
      code: "invalid_approval_transition",
    });
    await expect(transitionApproval(db, { id: a.id, userId: user.id, from: ["pending"], to: "approved" as never })).rejects.toMatchObject({
      code: "invalid_approval_status",
    });
    for (const s of TERMINAL_APPROVAL_STATUSES) expect(APPROVAL_TRANSITIONS[s]).toEqual([]);
    expect((await getApproval(db, user.id, a.id))?.status).toBe("pending");
  });

  it("matches a model of the state machine for random transition sequences", async () => {
    const { user } = await seedUser(db);
    const edges = APPROVAL_STATUSES.flatMap((f) => APPROVAL_TRANSITIONS[f].map((to) => ({ from: [f], to })));
    const step = fc.oneof(
      { weight: 3, arbitrary: fc.constantFrom(...edges) },
      { weight: 1, arbitrary: fc.record({ from: fc.subarray([...APPROVAL_STATUSES], { minLength: 1, maxLength: 3 }), to: fc.constantFrom(...APPROVAL_STATUSES) }) },
    );
    await fc.assert(
      fc.asyncProperty(fc.array(step, { minLength: 1, maxLength: 8 }), async (steps) => {
        const a = await openCard(user.id, { maxPending: null });
        let model: ApprovalStatus = "pending";
        for (const s of steps) {
          const legal = s.from.every((f) => APPROVAL_TRANSITIONS[f].includes(s.to));
          const result = await transitionApproval(db, { id: a.id, userId: user.id, from: s.from, to: s.to }).then(
            (row) => ({ row }),
            (error: { code?: string }) => ({ error }),
          );
          if (!legal) {
            expect("error" in result && result.error.code).toBe("invalid_approval_transition");
            continue;
          }
          if (s.from.includes(model)) {
            expect("row" in result && result.row?.status).toBe(s.to);
            model = s.to;
          } else {
            expect("row" in result && result.row).toBeNull();
          }
        }
        const stored = await getApproval(db, user.id, a.id);
        expect(stored?.status).toBe(model);
        expect(stored?.decidedAt !== null).toBe((TERMINAL_APPROVAL_STATUSES as readonly string[]).includes(model));
      }),
      { numRuns: 60 },
    );
  });
});

describe("approval queries", () => {
  it("lists by status, newest first", async () => {
    const { user } = await seedUser(db);
    const a = await openCard(user.id, { now: at(1) });
    const b = await openCard(user.id, { now: at(2) });
    await transitionApproval(db, { id: a.id, userId: user.id, from: ["pending"], to: "rejected" });
    expect((await listApprovals(db, { userId: user.id })).map((x) => x.id)).toEqual([b.id, a.id]);
    expect((await listApprovals(db, { userId: user.id, status: "pending" })).map((x) => x.id)).toEqual([b.id]);
    expect((await listApprovals(db, { userId: user.id, status: ["pending", "rejected"] })).map((x) => x.id)).toEqual([b.id, a.id]);
    await expect(listApprovals(db, { userId: user.id, status: "nope" as never })).rejects.toMatchObject({ code: "invalid_approval_status" });
  });

  it("finds expired cards, passed signing windows and in-flight approvals for the jobs", async () => {
    const { user } = await seedUser(db);
    const expired = await openCard(user.id, { expiresAt: at(1000) });
    const fresh = await openCard(user.id, { expiresAt: at(10_000) });
    const signing = await openCard(user.id, { expiresAt: at(10_000) });
    await transitionApproval(db, { id: signing.id, userId: user.id, from: ["pending"], to: "preparing" });
    await transitionApproval(db, { id: signing.id, userId: user.id, from: ["preparing"], to: "awaiting_signature", patch: { signatureDeadline: at(500) } });

    const expiredIds = (await listExpiredApprovals(db, at(1000))).map((x) => x.id);
    expect(expiredIds).toContain(expired.id);
    expect(expiredIds).not.toContain(fresh.id);
    expect((await listApprovalsPastSignatureDeadline(db, at(500))).map((x) => x.id)).toContain(signing.id);
    expect((await listApprovalsPastSignatureDeadline(db, at(499))).map((x) => x.id)).not.toContain(signing.id);
    const inFlight = (await listInFlightApprovals(db)).map((x) => x.id);
    expect(inFlight).toContain(signing.id);
    expect(inFlight).not.toContain(fresh.id);
  });

  it("lists approvals left in a status since a time, oldest first, for the recovery pass", async () => {
    const { user } = await seedUser(db);
    const old = await openCard(user.id);
    const recent = await openCard(user.id);
    const waiting = await openCard(user.id);
    for (const [x, t] of [
      [old, at(1_000)],
      [recent, at(5_000)],
    ] as const) {
      await transitionApproval(db, { id: x.id, userId: user.id, from: ["pending"], to: "preparing", now: t });
      await transitionApproval(db, { id: x.id, userId: user.id, from: ["preparing"], to: "awaiting_signature", now: t });
      await transitionApproval(db, { id: x.id, userId: user.id, from: ["awaiting_signature"], to: "submitting", now: t });
    }
    expect((await listIdleApprovals(db, { status: "submitting", updatedBefore: at(1_000) })).map((x) => x.id)).not.toContain(old.id);
    const idle = (await listIdleApprovals(db, { status: "submitting", updatedBefore: at(1_001) })).map((x) => x.id);
    expect(idle).toContain(old.id);
    expect(idle).not.toContain(recent.id);
    expect(idle).not.toContain(waiting.id);
    const later = (await listIdleApprovals(db, { status: "submitting", updatedBefore: at(5_001) })).map((x) => x.id);
    expect(later.indexOf(old.id)).toBeGreaterThanOrEqual(0);
    expect(later.indexOf(old.id)).toBeLessThan(later.indexOf(recent.id));
    await expect(listIdleApprovals(db, { status: "nope" as never, updatedBefore: at(0) })).rejects.toMatchObject({ code: "invalid_approval_status" });
  });

  it("computes the signing window as min(10 min, artefact expiry − 60 s)", () => {
    expect(signatureDeadline(T0).toISOString()).toBe(at(600_000).toISOString());
    expect(signatureDeadline(T0, at(3_600_000)).toISOString()).toBe(at(600_000).toISOString());
    expect(signatureDeadline(T0, at(180_000)).toISOString()).toBe(at(120_000).toISOString());
  });
});
