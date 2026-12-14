/**
 * Service doubles for route, /mcp and job tests: fakeServices() stubs every service method so a test
 * states exactly which calls it expects, and recordingEvents() is an in-memory EventsService whose
 * emitted events a test can assert on (plan 6.1 event types, SSE tickets).
 */
import { PeraError } from "@pera/core";
import type { JsonObject } from "@pera/db";
import type { Clock } from "../context";
import { EVENT_TYPES, type EventType, type EventsService, type Services, type StreamEvent } from "../services/types";
import { ManualClock } from "./clock";

type MethodKind = "async" | "sync";

/** Every method of every service and whether it returns a promise; the type keeps this list complete. */
const SERVICE_METHODS: { [S in keyof Services]: Record<keyof Services[S], MethodKind> } = {
  events: { emit: "async", subscribe: "sync", issueTicket: "sync", redeemTicket: "sync" },
  operations: { runTool: "async" },
  approvals: {
    list: "async",
    get: "async",
    prepare: "async",
    submitSignatures: "async",
    reject: "async",
    status: "async",
    reconcile: "async",
    expire: "async",
    resolveUnknown: "async",
  },
  signing: { autoSigner: "sync" },
  grants: {
    create: "async",
    record: "async",
    activate: "async",
    kill: "async",
    signerRemoved: "async",
    signerCleared: "async",
    current: "async",
    publicByHash: "async",
    end: "async",
    expire: "async",
  },
};

export type ServiceOverrides = { [S in keyof Services]?: Partial<Services[S]> };

const notStubbed = (service: string, method: string): PeraError => new PeraError("not_stubbed", `${service}.${method} is not stubbed`);

function buildService(service: string, methods: Record<string, MethodKind>, override: object | undefined): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [method, kind] of Object.entries(methods)) {
    // Read through the prototype too, so a class instance works as an override, bound to itself.
    const given = override ? (override as Record<string, unknown>)[method] : undefined;
    if (typeof given === "function") out[method] = (given as (...args: unknown[]) => unknown).bind(override);
    else if (kind === "async") out[method] = () => Promise.reject(notStubbed(service, method));
    else
      out[method] = () => {
        throw notStubbed(service, method);
      };
  }
  return out;
}

/**
 * A Services object for tests: overridden methods are used as given; every other method fails with
 * PeraError("not_stubbed", "<service>.<method> is not stubbed") (a rejected promise for async
 * methods, a throw for the synchronous ones), so an unexpected call cannot pass silently.
 */
export function fakeServices(overrides: ServiceOverrides = {}): Services {
  const build = <S extends keyof Services>(name: S): Services[S] =>
    buildService(name, SERVICE_METHODS[name] as Record<string, MethodKind>, overrides[name]) as unknown as Services[S];
  return { events: build("events"), operations: build("operations"), approvals: build("approvals"), signing: build("signing"), grants: build("grants") };
}

/** An emitted event with the user it was emitted for. */
export interface RecordedEvent extends StreamEvent {
  userId: string;
}

export interface RecordingEvents extends EventsService {
  /** Every event emitted, in order. */
  readonly events: readonly RecordedEvent[];
  ofType(type: EventType, userId?: string): RecordedEvent[];
  forUser(userId: string): RecordedEvent[];
  /** Forgets recorded events (subscriptions and tickets stay). */
  clear(): void;
}

/** SSE tickets live 30 s (services/types.ts). */
export const TICKET_TTL_MS = 30_000;

/**
 * An in-memory EventsService: emit() records the event (sequential ids "1", "2", …, ts from the
 * clock) and pushes it synchronously to that user's subscribers; tickets are one-use and expire
 * after 30 s of clock time. Pass the test's clock (tc.clock) so ticket expiry follows it.
 */
export function recordingEvents(opts: { clock?: Clock } = {}): RecordingEvents {
  const clock = opts.clock ?? new ManualClock();
  const events: RecordedEvent[] = [];
  const listeners = new Map<string, Set<(event: StreamEvent) => void>>();
  const tickets = new Map<string, { userId: string; expiresAt: number }>();
  let nextId = 0;
  let nextTicket = 0;

  return {
    events,
    async emit(userId: string, type: EventType, payload: JsonObject): Promise<void> {
      if (!(EVENT_TYPES as readonly string[]).includes(type)) throw new PeraError("invalid_event_type", `unknown event type: ${String(type)}`);
      const stream: StreamEvent = { id: String(++nextId), type, ts: new Date(clock.now()).toISOString(), payload: structuredClone(payload) };
      events.push({ ...stream, userId });
      for (const listener of [...(listeners.get(userId) ?? [])]) listener({ ...stream, payload: structuredClone(stream.payload) });
    },
    subscribe(userId: string, listener: (event: StreamEvent) => void): () => void {
      let set = listeners.get(userId);
      if (!set) {
        set = new Set();
        listeners.set(userId, set);
      }
      set.add(listener);
      return () => {
        listeners.get(userId)?.delete(listener);
      };
    },
    issueTicket(userId: string): { ticket: string; expiresAt: string } {
      // Deterministic in tests; the real service issues random tickets.
      const ticket = `test-ticket-${++nextTicket}`;
      const expiresAt = clock.now() + TICKET_TTL_MS;
      tickets.set(ticket, { userId, expiresAt });
      return { ticket, expiresAt: new Date(expiresAt).toISOString() };
    },
    redeemTicket(ticket: string): string | null {
      const found = tickets.get(ticket);
      if (!found) return null;
      tickets.delete(ticket);
      return clock.now() < found.expiresAt ? found.userId : null;
    },
    ofType(type: EventType, userId?: string): RecordedEvent[] {
      return events.filter((e) => e.type === type && (userId === undefined || e.userId === userId));
    },
    forUser(userId: string): RecordedEvent[] {
      return events.filter((e) => e.userId === userId);
    },
    clear(): void {
      events.length = 0;
    },
  };
}
