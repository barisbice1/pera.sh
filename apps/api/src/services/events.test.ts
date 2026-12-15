import { randomUUID } from "node:crypto";
import { Writable } from "node:stream";
import { isPeraError, REDACT_PATHS } from "@pera/core";
import { listEvents, type JsonObject } from "@pera/db";
import { TEST_DB_TIMEOUT_MS } from "@pera/db/testing";
import pino from "pino";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { buildTestContext, TEST_NOW, type TestContext } from "../testing";
import { createEventsService, MAX_LIVE_TICKETS_PER_USER, TICKET_TTL_MS } from "./events";
import type { EventType, StreamEvent } from "./types";

/** A pino logger writing JSON lines into memory, with the production redaction. */
function memoryLogger() {
  const lines: string[] = [];
  const stream = new Writable({
    write(chunk, _encoding, done) {
      lines.push(...String(chunk).split("\n").filter(Boolean));
      done();
    },
  });
  const log = pino({ level: "debug", redact: { paths: REDACT_PATHS, censor: "[redacted]" } }, stream);
  return { log, lines, records: () => lines.map((l) => JSON.parse(l) as Record<string, unknown>) };
}

async function rejection(p: Promise<unknown>): Promise<unknown> {
  try {
    await p;
  } catch (e) {
    return e;
  }
  throw new Error("expected a rejection");
}

describe("createEventsService", () => {
  let tc: TestContext;
  const newUser = async (): Promise<string> => (await tc.createOwner({ fund: false })).userId;

  beforeAll(async () => {
    tc = await buildTestContext();
  }, TEST_DB_TIMEOUT_MS);
  afterAll(async () => tc?.close());
  afterEach(() => tc.clock.set(TEST_NOW));

  describe("emit and subscribe", () => {
    it("stores the event and pushes it to that user's subscribers only", async () => {
      const events = createEventsService(tc.ctx);
      const [a, b] = [await newUser(), await newUser()];
      const forA: StreamEvent[] = [];
      const forB: StreamEvent[] = [];
      events.subscribe(a, (e) => forA.push(e));
      events.subscribe(b, (e) => forB.push(e));

      await events.emit(a, "approval.requested", { approvalId: "ap_1", tool: "pay" });

      expect(forB).toEqual([]);
      expect(forA).toHaveLength(1);
      const [stored] = await listEvents(tc.db, { userId: a });
      expect(forA[0]).toEqual({ id: stored!.id, type: "approval.requested", ts: new Date(TEST_NOW).toISOString(), payload: { approvalId: "ap_1", tool: "pay" } });
      expect(stored).toMatchObject({ userId: a, type: "approval.requested", ts: forA[0]!.ts, payload: { approvalId: "ap_1", tool: "pay" } });
      expect(await listEvents(tc.db, { userId: b })).toEqual([]);
    });

    it("gives every subscription its own copy of the payload", async () => {
      const events = createEventsService(tc.ctx);
      const a = await newUser();
      const seen: JsonObject[] = [];
      events.subscribe(a, (e) => {
        (e.payload as { nested: { n: number } }).nested.n = 99;
      });
      events.subscribe(a, (e) => seen.push(e.payload));
      await events.emit(a, "wallet.funded", { nested: { n: 1 } });
      expect(seen).toEqual([{ nested: { n: 1 } }]);
    });

    it("refuses unknown event types and non-object payloads and stores nothing", async () => {
      const events = createEventsService(tc.ctx);
      const a = await newUser();
      const got: StreamEvent[] = [];
      events.subscribe(a, (e) => got.push(e));

      const badType = await rejection(events.emit(a, "operation.denied" as EventType, {}));
      expect(isPeraError(badType) && badType.code).toBe("invalid_event_type");
      const badPayload = await rejection(events.emit(a, "wallet.funded", ["not", "an", "object"] as unknown as JsonObject));
      expect(isPeraError(badPayload) && badPayload.code).toBe("invalid_event_payload");

      expect(got).toEqual([]);
      expect(await listEvents(tc.db, { userId: a })).toEqual([]);
    });

    it("drops a subscriber that throws, logs it without the payload, and still serves the others", async () => {
      const mem = memoryLogger();
      const events = createEventsService({ ...tc.ctx, log: mem.log });
      const a = await newUser();
      let thrown = 0;
      const healthy: StreamEvent[] = [];
      events.subscribe(a, () => {
        thrown += 1;
        throw new Error("socket gone");
      });
      events.subscribe(a, (e) => healthy.push(e));

      await events.emit(a, "grant.recorded", { secretish: "payload-value-xyz" });
      await events.emit(a, "grant.activated", {});

      expect(thrown).toBe(1);
      expect(healthy.map((e) => e.type)).toEqual(["grant.recorded", "grant.activated"]);
      const warnings = mem.records().filter((r) => r.msg === "event subscriber failed; unsubscribed");
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toMatchObject({ userId: a, type: "grant.recorded", err: "socket gone" });
      expect(mem.lines.join("\n")).not.toContain("payload-value-xyz");
    });

    it("stops delivering after unsubscribe, and a second unsubscribe is harmless", async () => {
      const events = createEventsService(tc.ctx);
      const a = await newUser();
      const got: StreamEvent[] = [];
      const unsubscribe = events.subscribe(a, (e) => got.push(e));
      await events.emit(a, "wallet.funded", { n: 1 });
      unsubscribe();
      unsubscribe();
      await events.emit(a, "wallet.funded", { n: 2 });
      expect(got.map((e) => e.payload)).toEqual([{ n: 1 }]);
      // A later subscriber for the same user is not affected by the stale unsubscribe.
      const later: StreamEvent[] = [];
      events.subscribe(a, (e) => later.push(e));
      unsubscribe();
      await events.emit(a, "wallet.funded", { n: 3 });
      expect(later.map((e) => e.payload)).toEqual([{ n: 3 }]);
    });

    it("counts the same function subscribed twice as two subscriptions", async () => {
      const events = createEventsService(tc.ctx);
      const a = await newUser();
      const got: string[] = [];
      const listener = (e: StreamEvent) => got.push(e.type);
      const first = events.subscribe(a, listener);
      events.subscribe(a, listener);
      await events.emit(a, "approval.resolved", {});
      expect(got).toHaveLength(2);
      first();
      await events.emit(a, "approval.resolved", {});
      expect(got).toHaveLength(3);
    });

    it("does not fan out an event whose insert failed", async () => {
      const events = createEventsService(tc.ctx);
      // Well-formed but unknown: the insert fails on the users foreign key.
      const ghost = randomUUID();
      const got: StreamEvent[] = [];
      events.subscribe(ghost, (e) => got.push(e));
      await expect(events.emit(ghost, "wallet.funded", {})).rejects.toThrow();
      expect(got).toEqual([]);
    });
  });

  describe("ordering", () => {
    it("gives a user's events strictly increasing timestamps under a frozen clock", async () => {
      const events = createEventsService(tc.ctx);
      const a = await newUser();
      const live: StreamEvent[] = [];
      events.subscribe(a, (e) => live.push(e));
      for (const type of ["approval.requested", "approval.resolved", "operation.succeeded"] as const) await events.emit(a, type, {});
      expect(live.map((e) => e.ts)).toEqual([0, 1, 2].map((ms) => new Date(TEST_NOW + ms).toISOString()));
      const stored = await listEvents(tc.db, { userId: a });
      expect(stored.map((e) => e.id)).toEqual(live.map((e) => e.id));
    });

    it("follows the clock forward and never goes back when it is rewound", async () => {
      const events = createEventsService(tc.ctx);
      const a = await newUser();
      const live: StreamEvent[] = [];
      events.subscribe(a, (e) => live.push(e));
      await events.emit(a, "wallet.funded", {});
      tc.clock.advance(5_000);
      await events.emit(a, "wallet.funded", {});
      tc.clock.set(TEST_NOW - 3_600_000);
      await events.emit(a, "wallet.funded", {});
      expect(live.map((e) => Date.parse(e.ts) - TEST_NOW)).toEqual([0, 5_000, 5_001]);
    });

    it("floors at the newest stored event after a restart", async () => {
      const a = await newUser();
      tc.clock.set(TEST_NOW + 60_000);
      await createEventsService(tc.ctx).emit(a, "grant.recorded", {});
      // A new process whose clock is a minute behind the last stored event.
      tc.clock.set(TEST_NOW);
      const restarted = createEventsService(tc.ctx);
      await restarted.emit(a, "grant.activated", {});
      const stored = await listEvents(tc.db, { userId: a });
      expect(stored.map((e) => [e.type, Date.parse(e.ts) - TEST_NOW])).toEqual([
        ["grant.recorded", 60_000],
        ["grant.activated", 60_001],
      ]);
    });

    it("serialises concurrent emits of one user: stored order is delivery order", async () => {
      const events = createEventsService(tc.ctx);
      const a = await newUser();
      const live: StreamEvent[] = [];
      events.subscribe(a, (e) => live.push(e));
      await Promise.all(Array.from({ length: 10 }, (_, i) => events.emit(a, "approval.requested", { i })));
      const stored = await listEvents(tc.db, { userId: a });
      expect(stored).toHaveLength(10);
      expect(new Set(stored.map((e) => e.ts)).size).toBe(10);
      expect(live.map((e) => e.id)).toEqual(stored.map((e) => e.id));
    });

    it("keeps users independent", async () => {
      const events = createEventsService(tc.ctx);
      const [a, b] = [await newUser(), await newUser()];
      await events.emit(a, "wallet.funded", {});
      await events.emit(b, "wallet.funded", {});
      const [ea] = await listEvents(tc.db, { userId: a });
      const [eb] = await listEvents(tc.db, { userId: b });
      // Same millisecond for both: the strict ordering is per user.
      expect(ea!.ts).toBe(eb!.ts);
    });
  });

  describe("stream tickets", () => {
    it("issues 32 random bytes in base64url, valid for 30 s by the API clock", () => {
      const events = createEventsService(tc.ctx);
      const one = events.issueTicket("user-1");
      const two = events.issueTicket("user-1");
      expect(one.ticket).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(Buffer.from(one.ticket, "base64url")).toHaveLength(32);
      expect(one.ticket).not.toBe(two.ticket);
      expect(one.expiresAt).toBe(new Date(TEST_NOW + TICKET_TTL_MS).toISOString());
    });

    it("redeems a ticket exactly once", () => {
      const events = createEventsService(tc.ctx);
      const { ticket } = events.issueTicket("user-1");
      expect(events.redeemTicket(ticket)).toBe("user-1");
      expect(events.redeemTicket(ticket)).toBeNull();
    });

    it("accepts a ticket until just before 30 s and refuses it from then on", () => {
      const events = createEventsService(tc.ctx);
      const early = events.issueTicket("user-1").ticket;
      const late = events.issueTicket("user-1").ticket;
      tc.clock.advance(TICKET_TTL_MS - 1);
      expect(events.redeemTicket(early)).toBe("user-1");
      tc.clock.advance(1);
      expect(events.redeemTicket(late)).toBeNull();
      // Refused tickets are consumed too: winding the clock back does not revive them.
      tc.clock.set(TEST_NOW);
      expect(events.redeemTicket(late)).toBeNull();
    });

    it("refuses unknown, malformed and non-string tickets", () => {
      const events = createEventsService(tc.ctx);
      events.issueTicket("user-1");
      expect(events.redeemTicket("")).toBeNull();
      expect(events.redeemTicket("short")).toBeNull();
      expect(events.redeemTicket("A".repeat(43))).toBeNull();
      expect(events.redeemTicket(42 as unknown as string)).toBeNull();
      expect(events.redeemTicket(null as unknown as string)).toBeNull();
    });

    it("does not share tickets between service instances", () => {
      const { ticket } = createEventsService(tc.ctx).issueTicket("user-1");
      expect(createEventsService(tc.ctx).redeemTicket(ticket)).toBeNull();
    });

    it(`keeps at most ${MAX_LIVE_TICKETS_PER_USER} live tickets per user, dropping that user's oldest`, () => {
      const events = createEventsService(tc.ctx);
      const other = events.issueTicket("user-2").ticket;
      const mine = Array.from({ length: MAX_LIVE_TICKETS_PER_USER + 1 }, () => events.issueTicket("user-1").ticket);
      expect(events.redeemTicket(mine[0]!)).toBeNull();
      for (const t of mine.slice(1)) expect(events.redeemTicket(t)).toBe("user-1");
      expect(events.redeemTicket(other)).toBe("user-2");
    });

    it("lets a user hold new tickets again once the old ones expired", () => {
      const events = createEventsService(tc.ctx);
      for (let i = 0; i < MAX_LIVE_TICKETS_PER_USER; i++) events.issueTicket("user-1");
      tc.clock.advance(TICKET_TTL_MS);
      const fresh = Array.from({ length: MAX_LIVE_TICKETS_PER_USER }, () => events.issueTicket("user-1").ticket);
      for (const t of fresh) expect(events.redeemTicket(t)).toBe("user-1");
    });
  });
});
