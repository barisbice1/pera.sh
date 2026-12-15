/**
 * Owner-facing events (plan 6.1): the events table, the per-user fan-out behind the SSE stream, and
 * the one-use stream tickets that keep tokens out of query strings. Deny decisions never come here
 * (D1.11); callers only emit what the owner should see.
 *
 * Ordering: per user, emits are serialised and each event gets a timestamp strictly after the
 * previous one, so `ts` orders a user's events exactly as they were stored and fanned out, and a
 * reader that resumes after a `ts` misses nothing (routes/events.ts cursors). The API runs as one
 * instance (plan 5.3), so an in-process lock is enough.
 */
import { createHash, randomBytes } from "node:crypto";
import { errorMessage, PeraError, withKeyLock } from "@pera/core";
import { insertEvent, listEvents, type JsonObject } from "@pera/db";
import type { AppContext } from "../context";
import { EVENT_TYPES, type EventType, type EventsService, type StreamEvent } from "./types";

/** SSE tickets live 30 s (services/types.ts). */
export const TICKET_TTL_MS = 30_000;
/** Live tickets one user may hold; issuing more drops that user's oldest, so memory stays bounded. */
export const MAX_LIVE_TICKETS_PER_USER = 10;
/** 32 random bytes, base64url without padding. */
const TICKET_RE = /^[A-Za-z0-9_-]{43}$/;

type Listener = (event: StreamEvent) => void;
/** One entry per subscribe() call, so the same function subscribed twice is two subscriptions. */
interface Subscription {
  listener: Listener;
}

const isEventType = (type: unknown): type is EventType => typeof type === "string" && (EVENT_TYPES as readonly string[]).includes(type);
const isJsonObject = (v: unknown): v is JsonObject => typeof v === "object" && v !== null && !Array.isArray(v);
/** Tickets are kept as SHA-256 only: a heap dump or a stray log line never holds a usable ticket. */
const ticketKey = (ticket: string): string => createHash("sha256").update(ticket).digest("hex");

export function createEventsService(ctx: AppContext): EventsService {
  const subscriptions = new Map<string, Set<Subscription>>();
  /** Last ts (epoch ms) given to each user's events in this process. */
  const lastTs = new Map<string, number>();
  const tickets = new Map<string, { userId: string; expiresAt: number }>();

  /**
   * Strictly after the user's previous event, even with a frozen or rewound clock. The first emit
   * for a user in this process floors at the newest stored event (a restart, a clock step back).
   */
  async function nextTs(userId: string): Promise<number> {
    let floor = lastTs.get(userId);
    if (floor === undefined) {
      const [newest] = await listEvents(ctx.db, { userId, limit: 1 });
      floor = newest ? Date.parse(newest.ts) : Number.NEGATIVE_INFINITY;
    }
    return Math.max(ctx.clock.now(), floor + 1);
  }

  /** Synchronous delivery; a listener that throws is dropped (its stream is gone) and logged. */
  function fanOut(userId: string, event: StreamEvent): void {
    const subs = subscriptions.get(userId);
    if (!subs) return;
    for (const sub of [...subs]) {
      try {
        sub.listener({ ...event, payload: structuredClone(event.payload) });
      } catch (e) {
        subs.delete(sub);
        ctx.log.warn({ userId, type: event.type, err: errorMessage(e) }, "event subscriber failed; unsubscribed");
      }
    }
    if (subs.size === 0) subscriptions.delete(userId);
  }

  function sweepTickets(now: number): void {
    for (const [key, t] of tickets) if (t.expiresAt <= now) tickets.delete(key);
  }

  return {
    async emit(userId: string, type: EventType, payload: JsonObject): Promise<void> {
      if (!isEventType(type)) throw new PeraError("invalid_event_type", `unknown event type: ${String(type)}`);
      if (!isJsonObject(payload)) throw new PeraError("invalid_event_payload", "an event payload is a JSON object");
      await withKeyLock(`pera:events:${userId}`, async () => {
        const ts = await nextTs(userId);
        const row = await insertEvent(ctx.db, { userId, type, payload, ts: new Date(ts) });
        lastTs.set(userId, ts);
        // Inside the lock, so subscribers see a user's events in stored order.
        fanOut(userId, { id: row.id, type, ts: row.ts, payload: row.payload });
      });
    },

    subscribe(userId: string, listener: Listener): () => void {
      const sub: Subscription = { listener };
      let subs = subscriptions.get(userId);
      if (!subs) {
        subs = new Set();
        subscriptions.set(userId, subs);
      }
      subs.add(sub);
      return () => {
        const current = subscriptions.get(userId);
        if (!current) return;
        current.delete(sub);
        if (current.size === 0) subscriptions.delete(userId);
      };
    },

    issueTicket(userId: string): { ticket: string; expiresAt: string } {
      const now = ctx.clock.now();
      sweepTickets(now);
      const mine = [...tickets].filter(([, t]) => t.userId === userId);
      // Map order is insertion order: the first ones are the oldest.
      for (const [key] of mine.slice(0, Math.max(0, mine.length - (MAX_LIVE_TICKETS_PER_USER - 1)))) tickets.delete(key);
      const ticket = randomBytes(32).toString("base64url");
      const expiresAt = now + TICKET_TTL_MS;
      tickets.set(ticketKey(ticket), { userId, expiresAt });
      return { ticket, expiresAt: new Date(expiresAt).toISOString() };
    },

    redeemTicket(ticket: string): string | null {
      if (typeof ticket !== "string" || !TICKET_RE.test(ticket)) return null;
      const key = ticketKey(ticket);
      const found = tickets.get(key);
      if (!found) return null;
      // Single use: gone whether or not it was still valid.
      tickets.delete(key);
      return ctx.clock.now() < found.expiresAt ? found.userId : null;
    },
  };
}
