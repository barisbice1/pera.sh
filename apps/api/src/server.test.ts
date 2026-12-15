import { Writable } from "node:stream";
import { PeraError, REDACT_PATHS } from "@pera/core";
import { TEST_DB_TIMEOUT_MS } from "@pera/db/testing";
import type { FastifyInstance } from "fastify";
import pino from "pino";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { createAuthenticators } from "./http/auth";
import { BODY_LIMIT_BYTES, buildServer, corsOptions } from "./server";
import { createEventsService } from "./services/events";
import { buildTestContext, fakeServices, type TestContext } from "./testing";

const DASHBOARD = "http://localhost:5173";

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

describe("buildServer", () => {
  let tc: TestContext;
  let app: FastifyInstance;
  let mem: ReturnType<typeof memoryLogger>;

  beforeAll(async () => {
    tc = await buildTestContext();
  }, TEST_DB_TIMEOUT_MS);
  afterAll(async () => tc?.close());

  beforeEach(async () => {
    mem = memoryLogger();
    const ctx = { ...tc.ctx, log: mem.log };
    app = await buildServer({ ctx, services: fakeServices({ events: createEventsService(ctx) }), auth: createAuthenticators(ctx) });
    // Probe routes for the error mapping; added before ready like any route.
    app.get<{ Params: { code: string } }>("/v1/test/pera/:code", async (req) => {
      throw new PeraError(req.params.code, "boom", { details: { hint: 1 } });
    });
    app.get("/v1/test/zod", async () => z.object({ n: z.number() }).parse({ n: "x" }));
    app.get("/v1/test/crash", async () => {
      throw new Error("internal detail /var/lib/pera");
    });
    app.post("/v1/test/echo", async (req) => ({ got: req.body }));
    app.get("/v1/test/cached", async (_req, reply) => {
      reply.header("cache-control", "public, max-age=60");
      return { ok: true };
    });
    app.get("/open/test", async () => ({ ok: true }));
    await app.ready();
  });
  afterEach(async () => app?.close());

  const errorOf = (body: string) => (JSON.parse(body) as { error: { code: string; message: string; details?: unknown } }).error;

  it("answers /health without auth or caching rules", async () => {
    const res = await app.inject({ method: "GET", url: "/health" });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true, network: "stellar:testnet" });
    expect(res.headers["x-content-type-options"]).toBe("nosniff");
    expect(res.headers["cache-control"]).toBeUndefined();
  });

  it("answers unknown routes with the error shape", async () => {
    const res = await app.inject({ method: "GET", url: "/nope" });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({ error: { code: "not_found", message: "No such route." } });
  });

  it("wires the events routes (auth first)", async () => {
    const res = await app.inject({ method: "GET", url: "/v1/events" });
    expect([res.statusCode, errorOf(res.body).code]).toEqual([401, "unauthorized"]);
  });

  describe("CORS", () => {
    it("allows a preflight from a dashboard origin, without credentials", async () => {
      const res = await app.inject({
        method: "OPTIONS",
        url: "/v1/me",
        headers: { origin: DASHBOARD, "access-control-request-method": "POST", "access-control-request-headers": "authorization, content-type" },
      });
      expect(res.statusCode).toBe(204);
      expect(res.headers["access-control-allow-origin"]).toBe(DASHBOARD);
      expect(String(res.headers["access-control-allow-methods"]).split(/,\s*/)).toEqual(["GET", "POST", "PUT", "DELETE", "OPTIONS"]);
      expect(res.headers["access-control-allow-headers"]).toBe("authorization, content-type");
      expect(res.headers["access-control-max-age"]).toBe("600");
      expect(res.headers["access-control-allow-credentials"]).toBeUndefined();
      expect(String(res.headers.vary)).toMatch(/origin/i);
    });

    it("gives a preflight from any other origin no Access-Control-Allow-Origin", async () => {
      for (const origin of ["https://evil.example", "http://localhost:5174", "null"]) {
        const res = await app.inject({
          method: "OPTIONS",
          url: "/v1/me",
          headers: { origin, "access-control-request-method": "POST", "access-control-request-headers": "authorization" },
        });
        expect(res.headers["access-control-allow-origin"]).toBeUndefined();
        expect(res.headers["access-control-allow-credentials"]).toBeUndefined();
      }
    });

    it("reflects only dashboard origins on ordinary responses", async () => {
      const allowed = await app.inject({ method: "GET", url: "/health", headers: { origin: DASHBOARD } });
      expect(allowed.headers["access-control-allow-origin"]).toBe(DASHBOARD);
      const foreign = await app.inject({ method: "GET", url: "/health", headers: { origin: "https://evil.example" } });
      expect(foreign.headers["access-control-allow-origin"]).toBeUndefined();
    });

    it("builds its options from the configured origins", () => {
      expect(corsOptions(["https://a.example", "https://b.example"])).toMatchObject({ origin: ["https://a.example", "https://b.example"], credentials: false });
    });
  });

  describe("errors", () => {
    it.each([
      ["grant_state", 409],
      ["wallet_has_signers", 409],
      ["bridge_destination_not_found", 404],
      ["invalid_amount", 400],
      ["ticket_invalid", 401],
      ["too_many_pending", 429],
      ["privy_unavailable", 503],
    ])("maps PeraError %s to %i with code, message and details", async (code, status) => {
      const res = await app.inject({ method: "GET", url: `/v1/test/pera/${code}` });
      expect(res.statusCode).toBe(status);
      expect(res.json()).toEqual({ error: { code, message: "boom", details: { hint: 1 } } });
    });

    it("logs server-side PeraErrors through the context logger, client errors not", async () => {
      await app.inject({ method: "GET", url: "/v1/test/pera/friendbot_failed" });
      await app.inject({ method: "GET", url: "/v1/test/pera/something_broke" });
      await app.inject({ method: "GET", url: "/v1/test/pera/grant_state" });
      const failures = mem.records().filter((r) => r.msg === "request failed");
      expect(failures.map((r) => r.code)).toEqual(["friendbot_failed", "something_broke"]);
      expect(failures[1]).toMatchObject({ level: 50, route: "/v1/test/pera/:code" });
    });

    it("maps a ZodError to 400 invalid_request with the issues", async () => {
      const res = await app.inject({ method: "GET", url: "/v1/test/zod" });
      expect(res.statusCode).toBe(400);
      const err = errorOf(res.body);
      expect(err.code).toBe("invalid_request");
      expect(err.details).toEqual([expect.objectContaining({ path: ["n"] })]);
    });

    it("hides unexpected errors behind 500 internal and logs them", async () => {
      const res = await app.inject({ method: "GET", url: "/v1/test/crash" });
      expect(res.statusCode).toBe(500);
      expect(res.json()).toEqual({ error: { code: "internal", message: "Internal error." } });
      expect(mem.records().some((r) => r.msg === "unhandled error" && r.level === 50)).toBe(true);
    });

    it("refuses bodies over the limit with 413 body_too_large", async () => {
      const res = await app.inject({
        method: "POST",
        url: "/v1/test/echo",
        headers: { "content-type": "application/json" },
        payload: JSON.stringify({ blob: "x".repeat(BODY_LIMIT_BYTES) }),
      });
      expect([res.statusCode, errorOf(res.body).code]).toEqual([413, "body_too_large"]);
      const fits = await app.inject({ method: "POST", url: "/v1/test/echo", headers: { "content-type": "application/json" }, payload: JSON.stringify({ blob: "x".repeat(1024) }) });
      expect(fits.statusCode).toBe(200);
    });

    it("answers broken JSON with 400 invalid_request and other media types with 415", async () => {
      const broken = await app.inject({ method: "POST", url: "/v1/test/echo", headers: { "content-type": "application/json" }, payload: "{not json" });
      expect([broken.statusCode, errorOf(broken.body).code]).toEqual([400, "invalid_request"]);
      const poisoned = await app.inject({ method: "POST", url: "/v1/test/echo", headers: { "content-type": "application/json" }, payload: '{"__proto__":{"x":1}}' });
      expect([poisoned.statusCode, errorOf(poisoned.body).code]).toEqual([400, "invalid_request"]);
      const xml = await app.inject({ method: "POST", url: "/v1/test/echo", headers: { "content-type": "application/xml" }, payload: "<a/>" });
      expect([xml.statusCode, errorOf(xml.body).code]).toEqual([415, "unsupported_media_type"]);
    });

    it("takes an empty JSON body as no body, so bodyless POST routes work with the header set", async () => {
      for (const payload of ["", "  "]) {
        const empty = await app.inject({ method: "POST", url: "/v1/test/echo", headers: { "content-type": "application/json; charset=utf-8" }, payload });
        expect([empty.statusCode, empty.json()]).toEqual([200, {}]);
      }
    });
  });

  describe("agent tokens on /v1", () => {
    it("answers every /v1 route with 403 pat_not_allowed, also routes that take no token", async () => {
      for (const url of ["/v1/test/cached", "/v1/events", "/v1/no-such-route", "/v1"]) {
        const res = await app.inject({ method: "GET", url, headers: { authorization: "Bearer pat_abc" } });
        expect([url, res.statusCode, errorOf(res.body).code]).toEqual([url, 403, "pat_not_allowed"]);
      }
    });

    it("leaves other paths and other tokens alone", async () => {
      expect((await app.inject({ method: "GET", url: "/health", headers: { authorization: "Bearer pat_abc" } })).statusCode).toBe(200);
      expect((await app.inject({ method: "GET", url: "/open/test", headers: { authorization: "Bearer pat_abc" } })).statusCode).toBe(200);
      expect((await app.inject({ method: "GET", url: "/v1x/test", headers: { authorization: "Bearer pat_abc" } })).statusCode).toBe(404);
      expect((await app.inject({ method: "GET", url: "/v1/test/cached", headers: { authorization: "Bearer eyJ.identity" } })).statusCode).toBe(200);
    });
  });

  describe("response headers", () => {
    it("keeps /v1 responses out of shared caches unless the route says otherwise", async () => {
      const denied = await app.inject({ method: "GET", url: "/v1/events" });
      expect(denied.headers["cache-control"]).toBe("no-store");
      const cached = await app.inject({ method: "GET", url: "/v1/test/cached" });
      expect(cached.headers["cache-control"]).toBe("public, max-age=60");
      const open = await app.inject({ method: "GET", url: "/open/test" });
      expect(open.headers["cache-control"]).toBeUndefined();
      expect(open.headers["x-content-type-options"]).toBe("nosniff");
    });
  });

  describe("request log", () => {
    it("records method, path, route, status and time, and no header, token or query string", async () => {
      await app.inject({
        method: "GET",
        url: "/v1/events/stream?ticket=tkt-sensitive-value",
        headers: { authorization: "Bearer identity-token-value", cookie: "session=cookie-value" },
      });
      const [entry] = mem.records().filter((r) => r.msg === "request");
      expect(entry).toMatchObject({ level: 30, method: "GET", path: "/v1/events/stream", route: "/v1/events/stream", status: 401 });
      expect(typeof entry!.ms).toBe("number");
      expect(typeof entry!.reqId).toBe("string");
      const text = mem.lines.join("\n");
      for (const leaked of ["tkt-sensitive-value", "ticket=", "identity-token-value", "cookie-value", "authorization"]) expect(text).not.toContain(leaked);
    });

    it("logs /health at debug only", async () => {
      await app.inject({ method: "GET", url: "/health" });
      await app.inject({ method: "GET", url: "/open/test" });
      const levels = mem.records().filter((r) => r.msg === "request").map((r) => [r.path, r.level]);
      expect(levels).toEqual([
        ["/health", 20],
        ["/open/test", 30],
      ]);
    });
  });
});
