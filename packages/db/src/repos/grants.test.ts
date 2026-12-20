import { createHash } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { TEST_DB_TIMEOUT_MS, openTestDb, rejection, seedUser } from "../../testing";
import type { Db } from "../client";
import { sqlState } from "../rows";
import {
  activateGrant,
  createGrantDraft,
  endGrant,
  getActiveGrant,
  getCurrentGrant,
  getGrant,
  getGrantForEvaluation,
  getLatestGrant,
  getPublicGrantByHash,
  GRANT_DRAFT_TTL_MS,
  GRANT_RECORDED_TTL_MS,
  listGrants,
  listGrantsForExpiry,
  markGrantRecorded,
  type Grant,
} from "./grants";

let db: Db;
beforeAll(async () => {
  db = await openTestDb();
}, TEST_DB_TIMEOUT_MS);
afterAll(async () => {
  await db.close();
});

const hex = (s: string) => createHash("sha256").update(s).digest("hex");
const T0 = new Date("2026-12-13T10:00:00.000Z");
const at = (ms: number) => new Date(T0.getTime() + ms);
const HOUR = 60 * 60 * 1000;

async function draft(userId: string, opts: { now?: Date; expiresAt?: Date; tag?: string } = {}): Promise<Grant> {
  const now = opts.now ?? T0;
  const rules = { wallet: "G…", createdAt: now.toISOString(), tag: opts.tag ?? Math.random().toString(36) };
  return createGrantDraft(db, {
    userId,
    rules,
    rulesHash: hex(JSON.stringify(rules)),
    signerId: "kq_signer",
    expiresAt: opts.expiresAt ?? at(7 * 24 * HOUR),
    now,
  });
}

describe("grant lifecycle", () => {
  it("draft → recorded → active → ended(reason)", async () => {
    const { user } = await seedUser(db);
    const g = await draft(user.id);
    expect(g).toMatchObject({ status: "draft", manageDataTx: null, endReason: null, createdAt: T0.toISOString() });

    const tx = hex("manage-data").toUpperCase();
    const recorded = await markGrantRecorded(db, { id: g.id, userId: user.id, manageDataTx: tx, now: at(1000) });
    expect(recorded?.replaced).toEqual([]);
    expect(recorded?.grant).toMatchObject({ status: "recorded", manageDataTx: tx.toLowerCase(), recordedAt: at(1000).toISOString() });
    expect(await getCurrentGrant(db, user.id)).toMatchObject({ id: g.id, status: "recorded" });
    expect(await getActiveGrant(db, user.id)).toBeNull();

    const active = await activateGrant(db, { id: g.id, userId: user.id, now: at(2000) });
    expect(active).toMatchObject({ status: "active", activatedAt: at(2000).toISOString() });
    expect(await getActiveGrant(db, user.id)).toEqual(active);

    const ended = await endGrant(db, { id: g.id, userId: user.id, reason: "kill_switch", now: at(3000) });
    expect(ended).toMatchObject({ status: "ended", endReason: "kill_switch", endedAt: at(3000).toISOString() });
    expect(await getCurrentGrant(db, user.id)).toBeNull();
    expect(await getLatestGrant(db, user.id)).toEqual(ended);
  });

  it("never activates a grant that already reached expires_at", async () => {
    const { user } = await seedUser(db);
    const g = await draft(user.id, { expiresAt: at(60_000) });
    await markGrantRecorded(db, { id: g.id, userId: user.id, manageDataTx: hex("short"), now: at(1000) });
    expect(await activateGrant(db, { id: g.id, userId: user.id, now: at(60_000) })).toBeNull();
    expect((await getGrant(db, user.id, g.id))?.status).toBe("recorded");
    expect(await activateGrant(db, { id: g.id, userId: user.id, now: at(59_999) })).toMatchObject({ status: "active" });
  });

  it("stores the rules hash in lower case", async () => {
    const { user } = await seedUser(db);
    const rulesHash = hex("upper").toUpperCase();
    const g = await createGrantDraft(db, { userId: user.id, rules: { a: 1 }, rulesHash, signerId: "kq", expiresAt: at(HOUR), now: T0 });
    expect(g.rulesHash).toBe(rulesHash.toLowerCase());
  });

  // Every step passes its own time: the grant expires 7 days after T0, so a step left on the real
  // clock would stop activating once that date has passed.
  it("rejects transitions out of order", async () => {
    const { user } = await seedUser(db);
    const g = await draft(user.id);
    const ids = { id: g.id, userId: user.id };
    expect(await activateGrant(db, { ...ids, now: at(1000) })).toBeNull();
    expect(await markGrantRecorded(db, { ...ids, manageDataTx: hex("a"), now: at(2000) })).not.toBeNull();
    expect(await markGrantRecorded(db, { ...ids, manageDataTx: hex("b"), now: at(3000) })).toBeNull();
    expect(await activateGrant(db, { ...ids, now: at(4000) })).toMatchObject({ status: "active" });
    expect(await activateGrant(db, { ...ids, now: at(5000) })).toBeNull();
    expect(await endGrant(db, { ...ids, reason: "expired", from: ["recorded"], now: at(6000) })).toBeNull();
    expect(await endGrant(db, { ...ids, reason: "expired", now: at(7000) })).toMatchObject({ status: "ended", endReason: "expired" });
    // A second ender cannot overwrite the first reason.
    expect(await endGrant(db, { ...ids, reason: "kill_switch", now: at(8000) })).toBeNull();
    expect((await getGrant(db, user.id, g.id))?.endReason).toBe("expired");
  });

  it("recording a new grant replaces the previous recorded or active one", async () => {
    const { user } = await seedUser(db);
    const first = await draft(user.id);
    await markGrantRecorded(db, { id: first.id, userId: user.id, manageDataTx: hex("first"), now: at(1000) });
    expect(await activateGrant(db, { id: first.id, userId: user.id, now: at(2000) })).toMatchObject({ status: "active" });
    const second = await draft(user.id);
    const r = await markGrantRecorded(db, { id: second.id, userId: user.id, manageDataTx: hex("second"), now: at(5000) });
    expect(r?.grant).toMatchObject({ id: second.id, status: "recorded" });
    expect(r?.replaced).toHaveLength(1);
    expect(r?.replaced[0]).toMatchObject({ id: first.id, status: "ended", endReason: "replaced", endedAt: at(5000).toISOString() });
    expect(await getActiveGrant(db, user.id)).toBeNull();
    expect((await getCurrentGrant(db, user.id))?.id).toBe(second.id);

    const third = await draft(user.id);
    const r3 = await markGrantRecorded(db, { id: third.id, userId: user.id, manageDataTx: hex("third"), now: at(6000) });
    expect(r3?.replaced.map((g) => g.id)).toEqual([second.id]);
  });

  it("leaves drafts alone when another grant is recorded", async () => {
    const { user } = await seedUser(db);
    const a = await draft(user.id);
    const b = await draft(user.id);
    await markGrantRecorded(db, { id: b.id, userId: user.id, manageDataTx: hex("b"), now: at(1000) });
    expect((await getGrant(db, user.id, a.id))?.status).toBe("draft");
  });

  it("enforces one recorded-or-active grant per user in the schema", async () => {
    const { user } = await seedUser(db);
    const a = await draft(user.id);
    const b = await draft(user.id);
    await markGrantRecorded(db, { id: a.id, userId: user.id, manageDataTx: hex("a") });
    const e = await rejection(
      db.query("update grants set status = 'recorded', manage_data_tx = $3, recorded_at = now() where id = $1 and user_id = $2", [b.id, user.id, hex("b")]),
    );
    expect(sqlState(e)).toBe("23505");
  });

  it("keeps status, reason and timestamps consistent (CHECK constraints)", async () => {
    const { user } = await seedUser(db);
    const g = await draft(user.id);
    expect(sqlState(await rejection(db.query("update grants set status = 'ended' where id = $1", [g.id])))).toBe("23514");
    expect(sqlState(await rejection(db.query("update grants set status = 'active' where id = $1", [g.id])))).toBe("23514");
    expect(sqlState(await rejection(db.query("update grants set end_reason = 'bored' where id = $1", [g.id])))).toBe("23514");
    expect(
      sqlState(
        await rejection(createGrantDraft(db, { userId: user.id, rules: {}, rulesHash: "not-a-hash", signerId: "kq", expiresAt: at(HOUR) })),
      ),
    ).toBe("23514");
    await expect(endGrant(db, { id: g.id, userId: user.id, reason: "bored" as never })).rejects.toMatchObject({ code: "invalid_grant_end_reason" });
  });
});

describe("getGrantForEvaluation", () => {
  it("prefers the live grant, then the newest ended one, and never lets a newer draft hide them", async () => {
    const { user } = await seedUser(db);
    expect(await getGrantForEvaluation(db, user.id)).toBeNull();
    const d0 = await draft(user.id, { now: at(0) });
    expect((await getGrantForEvaluation(db, user.id))?.id).toBe(d0.id);

    await markGrantRecorded(db, { id: d0.id, userId: user.id, manageDataTx: hex("eval-0"), now: at(1) });
    await activateGrant(db, { id: d0.id, userId: user.id, now: at(2) });
    const newerDraft = await draft(user.id, { now: at(3) });
    expect(await getLatestGrant(db, user.id)).toMatchObject({ id: newerDraft.id, status: "draft" });
    expect(await getGrantForEvaluation(db, user.id)).toMatchObject({ id: d0.id, status: "active" });

    await endGrant(db, { id: d0.id, userId: user.id, reason: "expired", now: at(4) });
    expect(await getGrantForEvaluation(db, user.id)).toMatchObject({ id: d0.id, status: "ended", endReason: "expired" });

    await markGrantRecorded(db, { id: newerDraft.id, userId: user.id, manageDataTx: hex("eval-1"), now: at(5) });
    expect(await getGrantForEvaluation(db, user.id)).toMatchObject({ id: newerDraft.id, status: "recorded" });

    const { user: other } = await seedUser(db);
    expect(await getGrantForEvaluation(db, other.id)).toBeNull();
  });
});

describe("grant scoping and lookups", () => {
  it("returns null for another user's grant id", async () => {
    const { user: owner } = await seedUser(db);
    const { user: other } = await seedUser(db);
    const g = await draft(owner.id);
    expect(await getGrant(db, other.id, g.id)).toBeNull();
    expect(await markGrantRecorded(db, { id: g.id, userId: other.id, manageDataTx: hex("x"), now: at(1000) })).toBeNull();
    expect(await markGrantRecorded(db, { id: g.id, userId: owner.id, manageDataTx: hex("x"), now: at(1000) })).not.toBeNull();
    expect(await activateGrant(db, { id: g.id, userId: other.id, now: at(2000) })).toBeNull();
    expect(await endGrant(db, { id: g.id, userId: other.id, reason: "kill_switch", now: at(3000) })).toBeNull();
    expect((await getGrant(db, owner.id, g.id))?.status).toBe("recorded");
  });

  it("lists newest first and finds public grants by hash, never drafts", async () => {
    const { user } = await seedUser(db);
    const older = await draft(user.id, { now: at(0) });
    const newer = await draft(user.id, { now: at(1000) });
    expect((await listGrants(db, user.id)).map((g) => g.id)).toEqual([newer.id, older.id]);
    expect(await getPublicGrantByHash(db, newer.rulesHash)).toBeNull();
    await markGrantRecorded(db, { id: newer.id, userId: user.id, manageDataTx: hex("pub"), now: at(2000) });
    expect((await getPublicGrantByHash(db, newer.rulesHash.toUpperCase()))?.id).toBe(newer.id);
  });
});

describe("listGrantsForExpiry", () => {
  it("returns stale drafts and recorded grants as abandoned, and active grants past expiry as expired", async () => {
    const { user } = await seedUser(db);
    const now = at(48 * HOUR);
    const staleDraft = await draft(user.id, { now: new Date(now.getTime() - GRANT_DRAFT_TTL_MS - 1) });
    const freshDraft = await draft(user.id, { now: new Date(now.getTime() - GRANT_DRAFT_TTL_MS + 60_000) });

    const { user: u2 } = await seedUser(db);
    const staleRecorded = await draft(u2.id);
    await markGrantRecorded(db, { id: staleRecorded.id, userId: u2.id, manageDataTx: hex("sr"), now: new Date(now.getTime() - GRANT_RECORDED_TTL_MS) });

    const { user: u3 } = await seedUser(db);
    const freshRecorded = await draft(u3.id);
    await markGrantRecorded(db, { id: freshRecorded.id, userId: u3.id, manageDataTx: hex("fr"), now: new Date(now.getTime() - 60_000) });

    const { user: u4 } = await seedUser(db);
    const expired = await draft(u4.id, { expiresAt: now });
    await markGrantRecorded(db, { id: expired.id, userId: u4.id, manageDataTx: hex("ex"), now: at(1000) });
    expect(await activateGrant(db, { id: expired.id, userId: u4.id, now: at(2000) })).toMatchObject({ status: "active" });

    const { user: u5 } = await seedUser(db);
    const live = await draft(u5.id, { expiresAt: new Date(now.getTime() + 1) });
    await markGrantRecorded(db, { id: live.id, userId: u5.id, manageDataTx: hex("live"), now: at(1000) });
    expect(await activateGrant(db, { id: live.id, userId: u5.id, now: at(2000) })).toMatchObject({ status: "active" });

    const due = new Map((await listGrantsForExpiry(db, now)).map((c) => [c.grant.id, c.reason]));
    expect(due.get(staleDraft.id)).toBe("abandoned");
    expect(due.get(staleRecorded.id)).toBe("abandoned");
    expect(due.get(expired.id)).toBe("expired");
    expect(due.has(freshDraft.id)).toBe(false);
    expect(due.has(freshRecorded.id)).toBe(false);
    expect(due.has(live.id)).toBe(false);

    // The job ends each one guarded by the status it saw; ended grants drop out.
    for (const [id, reason] of due) {
      const g = (await db.query<{ user_id: string; status: string }>("select user_id, status from grants where id = $1", [id]))[0]!;
      await endGrant(db, { id, userId: g.user_id, reason, from: [g.status as never], now });
    }
    const after = new Set((await listGrantsForExpiry(db, now)).map((c) => c.grant.id));
    expect(after.has(staleDraft.id) || after.has(expired.id)).toBe(false);
  });

  it("ends short drafts and recorded grants at expires_at without waiting for the 24 h / 1 h limit", async () => {
    const now = at(100 * HOUR);
    const { user: a } = await seedUser(db);
    const shortDraft = await draft(a.id, { now: new Date(now.getTime() - 120_000), expiresAt: new Date(now.getTime() - 60_000) });

    const { user: b } = await seedUser(db);
    const shortRecorded = await draft(b.id, { now: new Date(now.getTime() - 120_000), expiresAt: now });
    await markGrantRecorded(db, { id: shortRecorded.id, userId: b.id, manageDataTx: hex("short-rec"), now: new Date(now.getTime() - 60_000) });

    const { user: c } = await seedUser(db);
    // Past both its expiry and the 24 h draft limit: abandoned wins, as plan 5.6 names it.
    const staleShortDraft = await draft(c.id, { now: new Date(now.getTime() - GRANT_DRAFT_TTL_MS), expiresAt: new Date(now.getTime() - GRANT_DRAFT_TTL_MS + 60_000) });

    const { user: d } = await seedUser(db);
    const notYet = await draft(d.id, { now: new Date(now.getTime() - 120_000), expiresAt: new Date(now.getTime() + 1) });

    const due = new Map((await listGrantsForExpiry(db, now)).map((x) => [x.grant.id, x.reason]));
    expect(due.get(shortDraft.id)).toBe("expired");
    expect(due.get(shortRecorded.id)).toBe("expired");
    expect(due.get(staleShortDraft.id)).toBe("abandoned");
    expect(due.has(notYet.id)).toBe(false);
  });
});
