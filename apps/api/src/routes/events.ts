// Adapted from pera-wallet@09cf7f73:apps/api/src/routes/events.ts and apps/api/src/sse.ts
// Changed: the stream authenticates with a one-use 30 s ticket instead of a token in the query string,
// resumes from a cursor instead of replaying the last 20 events, sends CORS only to DASHBOARD_ORIGINS
// (no wildcard, no credentials), and ends on shutdown and for readers that stop reading; /admin is gone.

/**
 * GET /v1/events, POST /v1/events/ticket, GET /v1/events/stream (plan 6.1, 6.2).
 *
 * Cursors are opaque strings: the `ts` of the last event seen plus the ids seen at exactly that `ts`,
 * so a page boundary or a reconnect never drops an event that shares a millisecond with the previous
 * one. GET /v1/events returns `nextCursor`; every SSE event's `id:` is the cursor just after it, so
 * the dashboard reconnects with `?cursor=<lastEventId>` and receives what it missed, then live events.
 *
 * The stream takes no Authorization header: EventSource cannot send one, and tokens never travel in a
 * query string. The dashboard first POSTs /v1/events/ticket (identity token) and opens the stream with
 * that ticket, which works once and for 30 s.
 */
import { errorMessage, PeraError } from "@pera/core";
import { IsoTimestampSchema } from "@pera/core/types";
import { listEvents, sqlState, type DbOrTx } from "@pera/db";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import type { RegisterRoutes, RouteDeps } from "../http/types";
import type { EventType, StreamEvent } from "../services/types";

/** Comment line that keeps proxies and browsers from timing the stream out. */
export const HEARTBEAT_MS = 15_000;
/** Largest page; also bounds the ids a cursor carries, so one follow-up query stays within 1000 rows. */
export const MAX_EVENTS_PAGE = 500;
const DEFAULT_EVENTS_PAGE = 100;
/** Missed events replayed by one connection; past this the stream ends and the reader resumes from its last id. */
export const MAX_REPLAY = 1_000;
/** A reader this far behind is cut off (it reconnects with its cursor) instead of growing our memory. */
export const MAX_BUFFERED_BYTES = 1 << 20;

interface Cursor {
  ts: string;
  ids: string[];
}

const invalidCursor = (): PeraError => new PeraError("invalid_cursor", "invalid cursor: pass back a nextCursor or an SSE event id unchanged");

/**
 * The earliest cursor timestamp: the replay reads from one millisecond before it, which must still be
 * 0001-01-01T00:00:00.000Z or later (Postgres has no year 0; the format no year past 9999).
 */
const MIN_CURSOR_MS = Date.parse("0001-01-01T00:00:00.001Z");

export function encodeEventCursor(c: Cursor): string {
  return Buffer.from(JSON.stringify([c.ts, c.ids])).toString("base64url");
}

export function decodeEventCursor(cursor: string): Cursor {
  if (cursor.length > 64_000) throw invalidCursor();
  let v: unknown;
  try {
    v = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
  } catch {
    throw invalidCursor();
  }
  if (!Array.isArray(v) || v.length !== 2) throw invalidCursor();
  const [ts, ids] = v as [unknown, unknown];
  // Exactly toISOString's form, so cursor and event timestamps compare as strings.
  if (typeof ts !== "string" || !IsoTimestampSchema.safeParse(ts).success || Date.parse(ts) < MIN_CURSOR_MS) throw invalidCursor();
  if (!Array.isArray(ids) || ids.length > MAX_EVENTS_PAGE || !ids.every((id) => typeof id === "string" && id.length > 0 && id.length <= 64)) throw invalidCursor();
  return { ts, ids: ids as string[] };
}

/**
 * Follows the events a reader has seen and says where to resume after the last one.
 *
 * The events service gives each of a user's events its own, increasing millisecond, so a tie only
 * comes from rows written around it; up to MAX_EVENTS_PAGE events sharing one millisecond page exactly.
 * ISO timestamps of one format compare correctly as strings.
 */
export class EventCursor {
  private ts: string | null;
  private ids: string[];

  constructor(from: Cursor | null = null) {
    this.ts = from?.ts ?? null;
    this.ids = from ? [...from.ids] : [];
  }

  /**
   * True when `event` is at or before this position. A user's events are stored and fanned out in
   * ts order, so such an event already reached the reader: a live copy of a replayed event is dropped.
   */
  hasSeen(event: { id: string; ts: string }): boolean {
    if (this.ts === null) return false;
    return event.ts < this.ts || (event.ts === this.ts && this.ids.includes(event.id));
  }

  /** Records `event` as seen and returns the cursor just after it. */
  advance(event: { id: string; ts: string }): string {
    if (this.ts === null || event.ts > this.ts) {
      this.ts = event.ts;
      this.ids = [event.id];
    } else if (event.ts === this.ts && !this.ids.includes(event.id)) {
      // Keep the newest ids: dropping old ones can only repeat an event, never lose one.
      this.ids = [...this.ids, event.id].slice(-MAX_EVENTS_PAGE);
    }
    // An older ts cannot come from one user's ordered emits; the cursor stays where it is.
    return this.current()!;
  }

  position(): Cursor | null {
    return this.ts === null ? null : { ts: this.ts, ids: [...this.ids] };
  }

  current(): string | null {
    const p = this.position();
    return p ? encodeEventCursor(p) : null;
  }
}

const toStreamEvent = (e: { id: string; type: string; ts: string; payload: unknown }): StreamEvent => ({
  id: e.id,
  type: e.type as EventType,
  ts: e.ts,
  payload: e.payload as StreamEvent["payload"],
});

/** The user's events after `after` (oldest first), or the latest ones without a cursor. */
async function eventsAfter(db: DbOrTx, userId: string, after: Cursor | null, limit: number): Promise<StreamEvent[]> {
  if (!after) return (await listEvents(db, { userId, limit })).map(toStreamEvent);
  // listEvents is strictly after `since` with millisecond timestamps: one ms back includes the cursor's
  // own millisecond, whose already-seen ids are filtered out here.
  const seen = new Set(after.ids);
  let rows: Awaited<ReturnType<typeof listEvents>>;
  try {
    rows = await listEvents(db, { userId, since: new Date(Date.parse(after.ts) - 1), limit: limit + after.ids.length });
  } catch (e) {
    // The cursor's timestamp is the query's only datetime input: 22007 invalid format, 22008 out of range.
    const state = sqlState(e);
    if (state === "22007" || state === "22008") throw invalidCursor();
    throw e;
  }
  return rows
    .filter((e) => !(e.ts === after.ts && seen.has(e.id)))
    .slice(0, limit)
    .map(toStreamEvent);
}

/** A page of GET /v1/events. nextCursor: resume point after these events (the given cursor when empty). */
export async function eventsPage(db: DbOrTx, userId: string, opts: { cursor?: string | null; limit?: number }): Promise<{ items: StreamEvent[]; nextCursor: string | null }> {
  const after = opts.cursor ? decodeEventCursor(opts.cursor) : null;
  const limit = Math.min(Math.max(1, Math.trunc(opts.limit ?? DEFAULT_EVENTS_PAGE)), MAX_EVENTS_PAGE);
  const items = await eventsAfter(db, userId, after, limit);
  const cursor = new EventCursor(after);
  for (const e of items) cursor.advance(e);
  return { items, nextCursor: cursor.current() ?? opts.cursor ?? null };
}

const ListQuerySchema = z.object({
  cursor: z.string().min(1).max(64_000).optional(),
  limit: z.coerce.number().int().min(1).max(MAX_EVENTS_PAGE).optional(),
});

/** One SSE message. JSON.stringify never emits a raw newline, so `data:` is always one line. */
const frame = (id: string, event: StreamEvent): string => `id: ${id}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;

interface OpenStream {
  close(): void;
}

export interface EventsRoutesOptions {
  /** Heartbeat interval (default 15 s); tests shorten it. */
  heartbeatMs?: number;
  /** Unsent bytes after which a reader counts as stuck (default MAX_BUFFERED_BYTES); tests lower it. */
  maxBufferedBytes?: number;
}

interface StreamLimits {
  heartbeatMs: number;
  maxBufferedBytes: number;
}

async function openStream(req: FastifyRequest, reply: FastifyReply, deps: RouteDeps, streams: Set<OpenStream>, limits: StreamLimits): Promise<void> {
  const query = (req.query ?? {}) as Record<string, unknown>;
  // A bad cursor is refused before the ticket is redeemed, so the ticket is not burnt on it.
  let resume: Cursor | null = null;
  if (query.cursor !== undefined) {
    if (typeof query.cursor !== "string" || query.cursor.length === 0) throw invalidCursor();
    resume = decodeEventCursor(query.cursor);
  }
  const ticket = typeof query.ticket === "string" ? query.ticket : "";
  const userId = ticket ? deps.services.events.redeemTicket(ticket) : null;
  if (!userId) throw new PeraError("ticket_invalid", "The stream ticket is missing, used or expired: POST /v1/events/ticket for a new one.");

  const res = reply.raw;
  const cursor = new EventCursor(resume);
  let closed = false;
  // While the backlog is replayed, live events wait here so none overtakes it.
  let held: StreamEvent[] | null = resume ? [] : null;
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  let unsubscribe = (): void => {};
  const stream: OpenStream = { close };

  function cleanup(): void {
    if (closed) return;
    closed = true;
    if (heartbeat !== undefined) clearInterval(heartbeat);
    unsubscribe();
    streams.delete(stream);
    deps.ctx.log.debug({ userId }, "event stream closed");
  }
  function close(): void {
    cleanup();
    if (!res.writableEnded) res.end();
  }
  /** Writes `event` unless the reader already has it (the backlog and live events can overlap). */
  function send(event: StreamEvent): void {
    if (closed || cursor.hasSeen(event)) return;
    res.write(frame(cursor.advance(event), event));
    if (res.writableLength > limits.maxBufferedBytes) {
      // It reconnects from the last id it received, so it loses nothing.
      deps.ctx.log.warn({ userId, buffered: res.writableLength }, "event stream reader too slow; closing");
      close();
    }
  }

  reply.hijack();
  // Hooks (CORS for allowed origins, Vary) put their headers on the reply; hijacking bypasses
  // Fastify's send, so they are copied here.
  const headers: Record<string, string | number | string[]> = {};
  for (const [name, value] of Object.entries(reply.getHeaders())) if (value !== undefined) headers[name] = value;
  res.writeHead(200, {
    ...headers,
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache, no-transform",
    "x-content-type-options": "nosniff",
    connection: "keep-alive",
    "x-accel-buffering": "no",
  });
  // Subscribed before the first byte: every event emitted from here on reaches this reader.
  unsubscribe = deps.services.events.subscribe(userId, (event) => {
    if (held) held.push(event);
    else send(event);
  });
  streams.add(stream);
  // The response's close covers both a client that went away and our own end().
  res.on("close", cleanup);
  res.on("error", cleanup);
  // A client that left while the request was still in the hooks has already fired its close.
  if (res.destroyed || req.raw.socket.destroyed) {
    cleanup();
    return;
  }
  heartbeat = setInterval(() => {
    if (!closed) res.write(": ping\n\n");
  }, limits.heartbeatMs);
  heartbeat.unref?.();
  res.write(": connected\n\n");
  deps.ctx.log.debug({ userId, resume: resume !== null }, "event stream opened");

  if (!resume) return;
  try {
    let replayed = 0;
    while (!closed) {
      const page = await eventsAfter(deps.ctx.db, userId, cursor.position(), MAX_EVENTS_PAGE);
      for (const e of page) send(e);
      replayed += page.length;
      if (page.length < MAX_EVENTS_PAGE) break;
      if (replayed >= MAX_REPLAY) {
        // Bounded per connection: the reader reconnects from its last id and receives the rest.
        deps.ctx.log.info({ userId, replayed }, "event stream replay limit reached; closing so the reader resumes");
        close();
        return;
      }
    }
    const pending = held ?? [];
    held = null;
    for (const e of pending) send(e);
  } catch (e) {
    deps.ctx.log.error({ userId, err: errorMessage(e) }, "event stream replay failed; closing");
    close();
  }
}

/** The events routes with options (tests shorten the heartbeat and the buffer limit). */
export function createEventsRoutes(opts: EventsRoutesOptions = {}): RegisterRoutes {
  const limits: StreamLimits = { heartbeatMs: opts.heartbeatMs ?? HEARTBEAT_MS, maxBufferedBytes: opts.maxBufferedBytes ?? MAX_BUFFERED_BYTES };
  return (app: FastifyInstance, deps: RouteDeps) => {
    const streams = new Set<OpenStream>();
    // Open streams would keep app.close() waiting forever; end them before the server stops.
    app.addHook("preClose", async () => {
      for (const s of [...streams]) s.close();
    });

    app.get("/v1/events", async (req) => {
      const user = await deps.auth.dashboard(req);
      const q = ListQuerySchema.parse(req.query ?? {});
      return eventsPage(deps.ctx.db, user.userId, { cursor: q.cursor ?? null, limit: q.limit ?? DEFAULT_EVENTS_PAGE });
    });

    app.post("/v1/events/ticket", async (req, reply) => {
      const user = await deps.auth.dashboard(req);
      reply.header("cache-control", "no-store");
      return deps.services.events.issueTicket(user.userId);
    });

    // No HEAD twin: a HEAD request would hold a subscription open with nowhere to write.
    app.get("/v1/events/stream", { exposeHeadRoute: false }, (req, reply) => openStream(req, reply, deps, streams, limits));
  };
}

export const registerEventsRoutes: RegisterRoutes = createEventsRoutes();
