import { randomBytes } from "node:crypto";
import { once } from "node:events";
import net, { type AddressInfo } from "node:net";
import { Writable } from "node:stream";
import cors from "@fastify/cors";
import { REDACT_PATHS } from "@pera/core";
import { insertEvent, type DbOrTx } from "@pera/db";
import { TEST_DB_TIMEOUT_MS } from "@pera/db/testing";
import Fastify, { type FastifyInstance } from "fastify";
import pino from "pino";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { AppContext } from "../context";
import { createAuthenticators } from "../http/auth";
import { registerErrorHandler } from "../http/errors";
import { corsOptions } from "../server";
import { createEventsService } from "../services/events";
import type { EventsService, StreamEvent } from "../services/types";
import { buildTestContext, fakeServices, TEST_NOW, type TestContext, type TestOwner } from "../testing";
import { createEventsRoutes, decodeEventCursor, encodeEventCursor, EventCursor, eventsPage, MAX_EVENTS_PAGE, MAX_REPLAY, type EventsRoutesOptions } from "./events";

const DASHBOARD = "http://localhost:5173";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const iso = (ms: number) => new Date(ms).toISOString();

async function waitFor(check: () => boolean, what: string, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(5);
  }
}

/** A pino logger writing JSON lines into memory, with the production redaction. */
function memoryLogger() {
  const lines: string[] = [];
  const stream = new Writable({
    write(chunk, _encoding, done) {
      lines.push(...String(chunk).split("\n").filter(Boolean));
      done();
    },
  });
  return { log: pino({ level: "debug", redact: { paths: REDACT_PATHS, censor: "[redacted]" } }, stream), lines };
}

interface Frame {
  id?: string;
  event?: string;
  data?: string;
  comments: string[];
}

function parseFrames(text: string): Frame[] {
  return text
    .split("\n\n")
    .slice(0, -1)
    .map((block) => {
      const frame: Frame = { comments: [] };
      for (const line of block.split("\n")) {
        if (line.startsWith(":")) frame.comments.push(line.slice(1).trim());
        else if (line.startsWith("id: ")) frame.id = line.slice(4);
        else if (line.startsWith("event: ")) frame.event = line.slice(7);
        else if (line.startsWith("data: ")) frame.data = line.slice(6);
      }
      return frame;
    });
}

/** An SSE reader over fetch: the text so far, waits on it, and the events it carried. */
async function openSse(url: string, headers: Record<string, string> = {}) {
  const abort = new AbortController();
  const res = await fetch(url, { headers, signal: abort.signal });
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let ended = false;
  let pending: Promise<ReadableStreamReadResult<Uint8Array>> | null = null;

  async function readUntil(done: () => boolean, what: string, timeoutMs = 3_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!done()) {
      if (ended) throw new Error(`stream ended before ${what}; got:\n${text}`);
      const left = deadline - Date.now();
      if (left <= 0) throw new Error(`timed out waiting for ${what}; got:\n${text}`);
      pending ??= reader.read();
      const r = await Promise.race([pending, sleep(left).then(() => null)]);
      if (r === null) continue;
      pending = null;
      if (r.done) ended = true;
      else text += decoder.decode(r.value, { stream: true });
    }
  }

  const sse = {
    res,
    text: () => text,
    frames: () => parseFrames(text),
    events: (): Array<StreamEvent & { cursor: string }> =>
      parseFrames(text)
        .filter((f) => f.event !== undefined)
        .map((f) => ({ ...(JSON.parse(f.data!) as StreamEvent), cursor: f.id! })),
    until: readUntil,
    untilEvents: (n: number, timeoutMs?: number) => readUntil(() => sse.events().length >= n, `${n} events`, timeoutMs),
    untilEnd: (timeoutMs = 3_000) =>
      readUntil(() => ended, "the end of the stream", timeoutMs).catch((e: Error) => {
        if (!ended) throw e;
      }),
    ended: () => ended,
    close: () => abort.abort(),
  };
  return sse;
}

describe("events routes", () => {
  let tc: TestContext;
  let app: FastifyInstance;
  let base: string;
  let events: EventsService;
  let active = 0;
  let owner: TestOwner;

  /** A server with the real events service, real authenticators and the production CORS options. */
  async function start(opts: EventsRoutesOptions & { ctx?: AppContext; wrap?: (svc: EventsService) => EventsService } = {}): Promise<void> {
    const ctx = opts.ctx ?? tc.ctx;
    events = createEventsService(ctx);
    const inner = events;
    const counting: EventsService = {
      ...inner,
      subscribe(userId, listener) {
        active += 1;
        const off = inner.subscribe(userId, listener);
        let done = false;
        return () => {
          if (!done) {
            done = true;
            active -= 1;
          }
          off();
        };
      },
    };
    const services = fakeServices({ events: opts.wrap ? opts.wrap(counting) : counting });
    app = Fastify({ logger: false });
    registerErrorHandler(app);
    await app.register(cors, corsOptions(ctx.env.DASHBOARD_ORIGINS));
    await createEventsRoutes({ heartbeatMs: opts.heartbeatMs ?? 60_000, ...(opts.maxBufferedBytes ? { maxBufferedBytes: opts.maxBufferedBytes } : {}) })(app, {
      ctx,
      services,
      auth: createAuthenticators(ctx),
    });
    await app.listen({ host: "127.0.0.1", port: 0 });
    base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  }

  const bearer = (token: string) => ({ authorization: `Bearer ${token}` });
  const getJson = async (path: string, headers: Record<string, string> = {}) => {
    const res = await fetch(base + path, { headers });
    return { status: res.status, headers: res.headers, body: (await res.json()) as Record<string, unknown> };
  };
  const ticketFor = async (o: TestOwner): Promise<string> => {
    const res = await fetch(`${base}/v1/events/ticket`, { method: "POST", headers: bearer(o.identityToken) });
    expect(res.status).toBe(200);
    return ((await res.json()) as { ticket: string }).ticket;
  };
  const streamUrl = (ticket: string, cursor?: string) =>
    `${base}/v1/events/stream?ticket=${encodeURIComponent(ticket)}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`;

  beforeAll(async () => {
    tc = await buildTestContext();
  }, TEST_DB_TIMEOUT_MS);
  afterAll(async () => tc?.close());

  afterEach(async () => {
    await app?.close();
    active = 0;
    tc.clock.set(TEST_NOW);
  });

  describe("GET /v1/events", () => {
    it("needs the owner's identity token: none 401, a pat_ token 403, a bad token 401", async () => {
      await start();
      owner = await tc.createOwner({ fund: false });
      const { token } = await tc.createAgent(owner.userId);
      expect((await getJson("/v1/events")).body).toMatchObject({ error: { code: "unauthorized" } });
      const pat = await getJson("/v1/events", bearer(token));
      expect([pat.status, pat.body]).toEqual([403, expect.objectContaining({ error: expect.objectContaining({ code: "pat_not_allowed" }) })]);
      const bad = await getJson("/v1/events", bearer("not-a-privy-token"));
      expect([bad.status, (bad.body.error as { code: string }).code]).toEqual([401, "invalid_identity_token"]);
    });

    it("lists the latest events oldest first, then only what came after the cursor", async () => {
      await start();
      owner = await tc.createOwner({ fund: false });
      for (let i = 1; i <= 5; i++) await events.emit(owner.userId, "wallet.funded", { n: i });

      const first = await getJson("/v1/events?limit=2", bearer(owner.identityToken));
      expect(first.status).toBe(200);
      const page1 = first.body as { items: StreamEvent[]; nextCursor: string };
      expect(page1.items.map((e) => e.payload.n)).toEqual([4, 5]);
      expect(page1.items[0]).toMatchObject({ type: "wallet.funded", ts: iso(TEST_NOW + 3) });
      expect(decodeEventCursor(page1.nextCursor)).toEqual({ ts: iso(TEST_NOW + 4), ids: [page1.items[1]!.id] });

      const empty = (await getJson(`/v1/events?cursor=${page1.nextCursor}`, bearer(owner.identityToken))).body;
      expect(empty).toEqual({ items: [], nextCursor: page1.nextCursor });

      for (let i = 6; i <= 8; i++) await events.emit(owner.userId, "wallet.funded", { n: i });
      const page2 = (await getJson(`/v1/events?limit=2&cursor=${page1.nextCursor}`, bearer(owner.identityToken))).body as { items: StreamEvent[]; nextCursor: string };
      expect(page2.items.map((e) => e.payload.n)).toEqual([6, 7]);
      const page3 = (await getJson(`/v1/events?cursor=${page2.nextCursor}`, bearer(owner.identityToken))).body as { items: StreamEvent[]; nextCursor: string };
      expect(page3.items.map((e) => e.payload.n)).toEqual([8]);
      expect(first.headers.get("cache-control")).toBeNull(); // the server-wide no-store lives in server.ts
    });

    it("answers an owner without events with an empty list and a null cursor", async () => {
      await start();
      owner = await tc.createOwner({ fund: false });
      expect((await getJson("/v1/events", bearer(owner.identityToken))).body).toEqual({ items: [], nextCursor: null });
    });

    it("returns only the caller's events, whatever cursor it sends", async () => {
      await start();
      const alice = await tc.createOwner({ fund: false });
      const bob = await tc.createOwner({ fund: false });
      await events.emit(alice.userId, "approval.requested", { who: "alice" });
      await events.emit(bob.userId, "approval.requested", { who: "bob" });
      tc.clock.advance(10);
      await events.emit(alice.userId, "approval.resolved", { who: "alice" });

      const bobs = (await getJson("/v1/events", bearer(bob.identityToken))).body as { items: StreamEvent[] };
      expect(bobs.items.map((e) => e.payload.who)).toEqual(["bob"]);
      // A cursor is a position, not a capability: Alice's cursor read by Bob shows Bob's events only.
      const alices = (await getJson("/v1/events?limit=1", bearer(alice.identityToken))).body as { nextCursor: string };
      const before = encodeEventCursor({ ts: iso(TEST_NOW - 1_000), ids: [] });
      const viaCursor = (await getJson(`/v1/events?cursor=${before}`, bearer(bob.identityToken))).body as { items: StreamEvent[] };
      expect(viaCursor.items.map((e) => e.payload.who)).toEqual(["bob"]);
      const afterAlice = (await getJson(`/v1/events?cursor=${alices.nextCursor}`, bearer(bob.identityToken))).body as { items: StreamEvent[] };
      expect(afterAlice.items).toEqual([]);
    });

    it("pages through events that share a millisecond without losing or repeating one", async () => {
      await start();
      owner = await tc.createOwner({ fund: false });
      const tie = new Date(TEST_NOW);
      const inserted = [];
      for (let i = 0; i < 3; i++) inserted.push(await insertEvent(tc.db, { userId: owner.userId, type: "wallet.funded", payload: { i }, ts: tie }));
      inserted.push(await insertEvent(tc.db, { userId: owner.userId, type: "wallet.funded", payload: { i: 3 }, ts: new Date(TEST_NOW + 1) }));
      const expected = [...inserted].sort((a, b) => (a.ts === b.ts ? (a.id < b.id ? -1 : 1) : a.ts < b.ts ? -1 : 1)).map((e) => e.id);

      const seen: string[] = [];
      let cursor = encodeEventCursor({ ts: iso(TEST_NOW - 1), ids: [] });
      for (let round = 0; round < 5; round++) {
        const page = (await getJson(`/v1/events?limit=2&cursor=${cursor}`, bearer(owner.identityToken))).body as { items: StreamEvent[]; nextCursor: string };
        if (page.items.length === 0) break;
        seen.push(...page.items.map((e) => e.id));
        cursor = page.nextCursor;
      }
      expect(seen).toEqual(expected);
      expect(decodeEventCursor(cursor)).toEqual({ ts: iso(TEST_NOW + 1), ids: [inserted[3]!.id] });
    });

    it.each([
      ["not base64url JSON", "%%%"],
      ["JSON of another shape", Buffer.from(JSON.stringify({ ts: iso(TEST_NOW), ids: [] })).toString("base64url")],
      ["a missing id list", Buffer.from(JSON.stringify([iso(TEST_NOW)])).toString("base64url")],
      ["a timestamp that is not ISO", Buffer.from(JSON.stringify(["yesterday", []])).toString("base64url")],
      ["a date that does not exist", Buffer.from(JSON.stringify(["2026-02-30T00:00:00.000Z", []])).toString("base64url")],
      ["a timestamp without milliseconds", Buffer.from(JSON.stringify(["2026-12-14T12:00:00Z", []])).toString("base64url")],
      ["a bare number Date.parse reads as a year", Buffer.from(JSON.stringify(["1", []])).toString("base64url")],
      ["year 0, which Postgres has no room for", Buffer.from(JSON.stringify(["0000-06-01T00:00:00.000Z", []])).toString("base64url")],
      ["the first instant of year 1 (one millisecond back is year 0)", Buffer.from(JSON.stringify(["0001-01-01T00:00:00.000Z", []])).toString("base64url")],
      ["an expanded negative year", Buffer.from(JSON.stringify(["-000001-12-31T23:59:59.999Z", []])).toString("base64url")],
      ["non-string ids", Buffer.from(JSON.stringify([iso(TEST_NOW), [1, 2]])).toString("base64url")],
      ["too many ids", Buffer.from(JSON.stringify([iso(TEST_NOW), Array.from({ length: MAX_EVENTS_PAGE + 1 }, (_, i) => `id${i}`)])).toString("base64url")],
    ])("refuses a cursor with %s (400 invalid_cursor)", async (_what, cursor) => {
      await start();
      owner = await tc.createOwner({ fund: false });
      const res = await getJson(`/v1/events?cursor=${encodeURIComponent(cursor)}`, bearer(owner.identityToken));
      expect([res.status, (res.body.error as { code: string }).code]).toEqual([400, "invalid_cursor"]);
    });

    it("accepts the earliest cursor whose millisecond before is still a Postgres timestamp", async () => {
      await start();
      owner = await tc.createOwner({ fund: false });
      await events.emit(owner.userId, "wallet.funded", { n: 1 });
      const earliest = encodeEventCursor({ ts: "0001-01-01T00:00:00.001Z", ids: [] });
      const res = await getJson(`/v1/events?cursor=${earliest}`, bearer(owner.identityToken));
      expect(res.status).toBe(200);
      expect((res.body.items as StreamEvent[]).map((e) => e.payload.n)).toEqual([1]);
    });

    it.each(["0", String(MAX_EVENTS_PAGE + 1), "abc", "1.5"])("refuses limit=%s (400 invalid_request)", async (limit) => {
      await start();
      owner = await tc.createOwner({ fund: false });
      const res = await getJson(`/v1/events?limit=${limit}`, bearer(owner.identityToken));
      expect([res.status, (res.body.error as { code: string }).code]).toEqual([400, "invalid_request"]);
    });
  });

  describe("POST /v1/events/ticket", () => {
    it("issues a one-use 30 s stream ticket to the signed-in owner, never cached", async () => {
      await start();
      owner = await tc.createOwner({ fund: false });
      const res = await fetch(`${base}/v1/events/ticket`, { method: "POST", headers: bearer(owner.identityToken) });
      expect(res.status).toBe(200);
      expect(res.headers.get("cache-control")).toBe("no-store");
      const body = (await res.json()) as { ticket: string; expiresAt: string };
      expect(body.ticket).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(body.expiresAt).toBe(iso(TEST_NOW + 30_000));
      expect(events.redeemTicket(body.ticket)).toBe(owner.userId);
    });

    it("needs the identity token, not an agent token", async () => {
      await start();
      owner = await tc.createOwner({ fund: false });
      const { token } = await tc.createAgent(owner.userId);
      expect((await fetch(`${base}/v1/events/ticket`, { method: "POST" })).status).toBe(401);
      expect((await fetch(`${base}/v1/events/ticket`, { method: "POST", headers: bearer(token) })).status).toBe(403);
    });
  });

  describe("GET /v1/events/stream", () => {
    it("refuses a missing, unknown, used, expired or repeated ticket with 401 ticket_invalid", async () => {
      await start();
      owner = await tc.createOwner({ fund: false });
      const expectRefused = async (url: string, headers: Record<string, string> = {}) => {
        const res = await getJson(url.replace(base, ""), headers);
        expect([res.status, (res.body.error as { code: string }).code]).toEqual([401, "ticket_invalid"]);
      };
      await expectRefused("/v1/events/stream");
      await expectRefused(`/v1/events/stream?ticket=${randomBytes(32).toString("base64url")}`);
      // The identity token is no substitute: tokens never authenticate the stream.
      await expectRefused("/v1/events/stream", bearer(owner.identityToken));
      await expectRefused(`/v1/events/stream?ticket=${encodeURIComponent(owner.identityToken)}`);

      const used = await ticketFor(owner);
      const first = await openSse(streamUrl(used));
      expect(first.res.status).toBe(200);
      first.close();
      await expectRefused(streamUrl(used));

      const stale = await ticketFor(owner);
      tc.clock.advance(30_000);
      await expectRefused(streamUrl(stale));

      tc.clock.set(TEST_NOW);
      const t = await ticketFor(owner);
      await expectRefused(`/v1/events/stream?ticket=${t}&ticket=${t}`);
    });

    it("streams the owner's live events as id/event/data frames and logs no ticket", async () => {
      const mem = memoryLogger();
      await start({ ctx: { ...tc.ctx, log: mem.log } });
      owner = await tc.createOwner({ fund: false });
      const ticket = await ticketFor(owner);
      const sse = await openSse(streamUrl(ticket), { origin: DASHBOARD });
      expect(sse.res.status).toBe(200);
      expect(sse.res.headers.get("content-type")).toBe("text/event-stream; charset=utf-8");
      expect(sse.res.headers.get("cache-control")).toBe("no-cache, no-transform");
      expect(sse.res.headers.get("access-control-allow-origin")).toBe(DASHBOARD);
      expect(sse.res.headers.get("access-control-allow-credentials")).toBeNull();
      await sse.until(() => sse.text().includes(": connected"), "the connected comment");

      await events.emit(owner.userId, "approval.requested", { approvalId: "ap_1", tool: "pay" });
      await sse.untilEvents(1);
      const [frame] = sse.frames().filter((f) => f.event);
      expect(frame!.event).toBe("approval.requested");
      const [received] = sse.events();
      expect(received).toMatchObject({ type: "approval.requested", ts: iso(TEST_NOW), payload: { approvalId: "ap_1", tool: "pay" } });
      expect(decodeEventCursor(received!.cursor)).toEqual({ ts: received!.ts, ids: [received!.id] });

      sse.close();
      await waitFor(() => active === 0, "the stream to unsubscribe");
      const logged = mem.lines.join("\n");
      expect(logged).toContain("event stream opened");
      expect(logged).toContain("event stream closed");
      expect(logged).not.toContain(ticket);
    });

    it("delivers only the ticket holder's events", async () => {
      await start();
      const alice = await tc.createOwner({ fund: false });
      const bob = await tc.createOwner({ fund: false });
      const forAlice = await openSse(streamUrl(await ticketFor(alice)));
      const forBob = await openSse(streamUrl(await ticketFor(bob)));
      await waitFor(() => active === 2, "both subscriptions");
      await events.emit(alice.userId, "grant.recorded", { who: "alice" });
      await events.emit(bob.userId, "grant.recorded", { who: "bob" });
      await forAlice.untilEvents(1);
      await forBob.untilEvents(1);
      expect(forAlice.events().map((e) => e.payload.who)).toEqual(["alice"]);
      expect(forBob.events().map((e) => e.payload.who)).toEqual(["bob"]);
      forAlice.close();
      forBob.close();
    });

    it("sends a heartbeat comment", async () => {
      await start({ heartbeatMs: 20 });
      owner = await tc.createOwner({ fund: false });
      const sse = await openSse(streamUrl(await ticketFor(owner)));
      await sse.until(() => sse.frames().some((f) => f.comments.includes("ping")), "a ping");
      sse.close();
    });

    it("unsubscribes when the reader goes away", async () => {
      await start();
      owner = await tc.createOwner({ fund: false });
      const sse = await openSse(streamUrl(await ticketFor(owner)));
      await sse.until(() => sse.text().includes(": connected"), "the connected comment");
      expect(active).toBe(1);
      sse.close();
      await waitFor(() => active === 0, "the stream to unsubscribe");
      // Emitting afterwards reaches nobody and fails nothing.
      await events.emit(owner.userId, "wallet.funded", {});
    });

    it("sends CORS headers to dashboard origins only", async () => {
      await start();
      owner = await tc.createOwner({ fund: false });
      const allowed = await openSse(streamUrl(await ticketFor(owner)), { origin: DASHBOARD });
      expect(allowed.res.headers.get("access-control-allow-origin")).toBe(DASHBOARD);
      expect(allowed.res.headers.get("vary")).toMatch(/origin/i);
      allowed.close();
      const foreign = await openSse(streamUrl(await ticketFor(owner)), { origin: "https://evil.example" });
      expect(foreign.res.headers.get("access-control-allow-origin")).toBeNull();
      foreign.close();
      const refused = await fetch(`${base}/v1/events/stream`, { headers: { origin: "https://evil.example" } });
      expect(refused.status).toBe(401);
      expect(refused.headers.get("access-control-allow-origin")).toBeNull();
    });

    it("resumes after the last event id: missed events first, then live ones, each once", async () => {
      await start();
      owner = await tc.createOwner({ fund: false });
      const first = await openSse(streamUrl(await ticketFor(owner)));
      await waitFor(() => active === 1, "the subscription");
      await events.emit(owner.userId, "approval.requested", { n: 1 });
      await first.untilEvents(1);
      const lastId = first.events()[0]!.cursor;
      first.close();
      await waitFor(() => active === 0, "the first stream to close");

      await events.emit(owner.userId, "approval.resolved", { n: 2 });
      await events.emit(owner.userId, "operation.succeeded", { n: 3 });
      const resumed = await openSse(streamUrl(await ticketFor(owner), lastId));
      await resumed.untilEvents(2);
      await events.emit(owner.userId, "wallet.funded", { n: 4 });
      await resumed.untilEvents(3);
      expect(resumed.events().map((e) => e.payload.n)).toEqual([2, 3, 4]);
      // Each id is the resume point after its event.
      const ids = resumed.events().map((e) => decodeEventCursor(e.cursor));
      expect(ids.map((c) => c.ids.length)).toEqual([1, 1, 1]);
      resumed.close();
    });

    it("replays a backlog that races live events and still delivers each event once, in order", async () => {
      // The emit starts as the stream subscribes, so it lands before, during or after the replay query.
      await start({
        wrap: (svc) => ({
          ...svc,
          subscribe(userId, listener) {
            const off = svc.subscribe(userId, listener);
            void events.emit(userId, "operation.succeeded", { n: "racing" });
            return off;
          },
        }),
      });
      owner = await tc.createOwner({ fund: false });
      const start0 = encodeEventCursor({ ts: iso(TEST_NOW - 1), ids: [] });
      await events.emit(owner.userId, "approval.requested", { n: "stored" });
      const sse = await openSse(streamUrl(await ticketFor(owner), start0));
      await sse.untilEvents(2);
      await events.emit(owner.userId, "wallet.funded", { n: "live" });
      await sse.untilEvents(3);
      await sleep(30);
      expect(sse.events().map((e) => e.payload.n)).toEqual(["stored", "racing", "live"]);
      sse.close();
    });

    it("refuses a malformed cursor before redeeming the ticket", async () => {
      await start();
      owner = await tc.createOwner({ fund: false });
      const ticket = await ticketFor(owner);
      const bad = await getJson(`/v1/events/stream?ticket=${ticket}&cursor=%25%25`);
      expect([bad.status, (bad.body.error as { code: string }).code]).toEqual([400, "invalid_cursor"]);
      const empty = await getJson(`/v1/events/stream?ticket=${ticket}&cursor=`);
      expect(empty.status).toBe(400);
      const ok = await openSse(streamUrl(ticket));
      expect(ok.res.status).toBe(200);
      ok.close();
    });

    it("refuses a cursor Postgres could not replay from before redeeming the ticket", async () => {
      await start();
      owner = await tc.createOwner({ fund: false });
      const ticket = await ticketFor(owner);
      for (const ts of ["0001-01-01T00:00:00.000Z", "0000-06-01T00:00:00.000Z"]) {
        const bad = await getJson(`/v1/events/stream?ticket=${ticket}&cursor=${encodeEventCursor({ ts, ids: [] })}`);
        expect([bad.status, (bad.body.error as { code: string }).code], ts).toEqual([400, "invalid_cursor"]);
      }
      const ok = await openSse(streamUrl(ticket));
      expect(ok.res.status).toBe(200);
      ok.close();
    });

    it(`ends a resumed stream after ${MAX_REPLAY} replayed events; the next connection gets the rest`, async () => {
      await start();
      owner = await tc.createOwner({ fund: false });
      const total = MAX_REPLAY + 5;
      await tc.db.query(
        `insert into events (id, user_id, ts, type, payload)
         select 'bulk-' || lpad(g::text, 5, '0'), $1, $2::timestamptz + make_interval(secs => g / 1000.0), 'wallet.funded', jsonb_build_object('n', g)
         from generate_series(1, $3::int) g`,
        [owner.userId, iso(TEST_NOW), total],
      );
      const from = encodeEventCursor({ ts: iso(TEST_NOW), ids: [] });
      const first = await openSse(streamUrl(await ticketFor(owner), from));
      await first.untilEnd(10_000);
      expect(first.events()).toHaveLength(MAX_REPLAY);
      expect(first.events().at(-1)!.payload.n).toBe(MAX_REPLAY);

      const rest = await openSse(streamUrl(await ticketFor(owner), first.events().at(-1)!.cursor));
      await rest.untilEvents(total - MAX_REPLAY);
      expect(rest.events().map((e) => e.payload.n)).toEqual([1001, 1002, 1003, 1004, 1005]);
      expect(rest.ended()).toBe(false);
      rest.close();
    }, 30_000);

    it("cuts off a reader that stops reading instead of buffering for it", async () => {
      const mem = memoryLogger();
      await start({ ctx: { ...tc.ctx, log: mem.log }, maxBufferedBytes: 64 * 1024 });
      owner = await tc.createOwner({ fund: false });
      const ticket = await ticketFor(owner);
      const port = (app.server.address() as AddressInfo).port;
      const socket = net.connect(port, "127.0.0.1");
      await once(socket, "connect");
      socket.write(`GET /v1/events/stream?ticket=${ticket} HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n`);
      await once(socket, "data");
      socket.pause();
      expect(active).toBe(1);

      const blob = "x".repeat(256 * 1024);
      for (let i = 0; i < 40 && active > 0; i++) await events.emit(owner.userId, "wallet.funded", { i, blob });
      await waitFor(() => active === 0, "the stuck reader to be cut off", 10_000);
      expect(mem.lines.some((l) => l.includes("reader too slow"))).toBe(true);
      socket.destroy();
    }, 30_000);

    it("ends open streams when the server closes", async () => {
      await start();
      owner = await tc.createOwner({ fund: false });
      const sse = await openSse(streamUrl(await ticketFor(owner)));
      await sse.until(() => sse.text().includes(": connected"), "the connected comment");
      const closing = app.close();
      await sse.untilEnd();
      await closing;
      expect(active).toBe(0);
    });

    it("has no HEAD route that would hold a subscription", async () => {
      await start();
      owner = await tc.createOwner({ fund: false });
      const res = await fetch(streamUrl(await ticketFor(owner)), { method: "HEAD" });
      expect(res.status).toBe(404);
      expect(active).toBe(0);
    });
  });
});

describe("eventsPage", () => {
  const refusing = (code: string) =>
    ({
      kind: "pglite",
      inTransaction: false,
      query: async () => {
        throw Object.assign(new Error("date/time input refused"), { code });
      },
    }) as unknown as DbOrTx;

  it("answers invalid_cursor when Postgres still refuses the cursor's timestamp (22007, 22008)", async () => {
    const cursor = encodeEventCursor({ ts: iso(TEST_NOW), ids: [] });
    for (const code of ["22007", "22008"]) {
      await expect(eventsPage(refusing(code), "user-1", { cursor }), code).rejects.toMatchObject({ code: "invalid_cursor" });
    }
    // Without a cursor such an error is not the caller's: it passes through, as does any other error.
    await expect(eventsPage(refusing("22008"), "user-1", {})).rejects.toMatchObject({ code: "22008" });
    await expect(eventsPage(refusing("57P01"), "user-1", { cursor })).rejects.toMatchObject({ code: "57P01" });
  });
});

describe("EventCursor", () => {
  it("resets on a newer timestamp and gathers ids within one", () => {
    const c = new EventCursor();
    expect(c.current()).toBeNull();
    c.advance({ id: "a", ts: iso(TEST_NOW) });
    c.advance({ id: "b", ts: iso(TEST_NOW) });
    expect(c.position()).toEqual({ ts: iso(TEST_NOW), ids: ["a", "b"] });
    c.advance({ id: "c", ts: iso(TEST_NOW + 1) });
    expect(c.position()).toEqual({ ts: iso(TEST_NOW + 1), ids: ["c"] });
    // An older event does not move it back.
    c.advance({ id: "z", ts: iso(TEST_NOW - 5) });
    expect(c.position()).toEqual({ ts: iso(TEST_NOW + 1), ids: ["c"] });
  });

  it("knows which events are at or before it", () => {
    const c = new EventCursor({ ts: iso(TEST_NOW), ids: ["a"] });
    expect(c.hasSeen({ id: "a", ts: iso(TEST_NOW) })).toBe(true);
    expect(c.hasSeen({ id: "old", ts: iso(TEST_NOW - 1) })).toBe(true);
    expect(c.hasSeen({ id: "b", ts: iso(TEST_NOW) })).toBe(false);
    expect(c.hasSeen({ id: "new", ts: iso(TEST_NOW + 1) })).toBe(false);
    expect(new EventCursor().hasSeen({ id: "a", ts: iso(TEST_NOW) })).toBe(false);
  });

  it(`keeps the newest ${MAX_EVENTS_PAGE} ids of one millisecond`, () => {
    const c = new EventCursor();
    for (let i = 0; i <= MAX_EVENTS_PAGE; i++) c.advance({ id: `id${i}`, ts: iso(TEST_NOW) });
    const ids = c.position()!.ids;
    expect(ids).toHaveLength(MAX_EVENTS_PAGE);
    expect(ids[0]).toBe("id1");
    // Its encoding stays a valid cursor.
    expect(decodeEventCursor(c.current()!).ids).toEqual(ids);
  });
});
