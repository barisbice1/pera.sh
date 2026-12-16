/**
 * docs/openapi.json is the dashboard contract: it must match what the generator produces from the
 * code now (pnpm openapi --check), cover every DASHBOARD_ROUTES entry with the right security, and
 * carry the error envelope with every error code and its HTTP status.
 */
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import type { RecordedExchange } from "./lib/dev-mock/client";
import { DASHBOARD_ROUTES, EVENT_TYPES, statusFor } from "./lib/dev-mock/internals";
import { openApiPath } from "./lib/openapi/document";
import { errorCodeTable } from "./lib/openapi/errors";
import { checkAgainstSchemas, generateOpenApi, runOpenApiCli } from "./lib/openapi/generate";
import { ExampleNormalizer } from "./lib/openapi/normalize";

/** The document is plain JSON; the assertions below check its shape. */
type Doc = any;

let text: string;
let doc: Doc;

beforeAll(async () => {
  ({ text, document: doc } = await generateOpenApi());
}, 120_000);

const quiet = { log: () => undefined, error: () => undefined };
const op = (method: string, path: string): Doc => doc.paths[openApiPath(path)]?.[method.toLowerCase()];
/** A response object, its $ref followed into components.responses. */
const resolve = (r: Doc): Doc => (r?.$ref ? doc.components.responses[r.$ref.split("/").pop()] : r);

describe("pnpm openapi", () => {
  it("docs/openapi.json is up to date (--check)", async () => {
    const lines: string[] = [];
    const code = await runOpenApiCli(["--check"], { generate: async () => text, log: (l) => lines.push(l), error: (l) => lines.push(l) });
    expect(lines).toEqual(["docs/openapi.json is up to date."]);
    expect(code).toBe(0);
  });

  it("--check exits 1 when the file differs or is missing and leaves it alone; without --check it writes", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pera-openapi-"));
    try {
      const file = join(dir, "openapi.json");
      await writeFile(file, "{}\n");
      const errors: string[] = [];
      expect(await runOpenApiCli(["--check"], { path: file, generate: async () => text, ...quiet, error: (l) => errors.push(l) })).toBe(1);
      expect(errors.join("\n")).toContain('First difference at line 1:\n  file:      {}\n  generated: {');
      expect(await readFile(file, "utf8")).toBe("{}\n");
      expect(await runOpenApiCli(["--check"], { path: join(dir, "missing.json"), generate: async () => text, ...quiet })).toBe(1);
      expect(await runOpenApiCli([], { path: file, generate: async () => text, ...quiet })).toBe(0);
      expect(await readFile(file, "utf8")).toBe(text);
      expect(await runOpenApiCli(["--fix"], { path: file, generate: async () => text, ...quiet })).toBe(2);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("folds random values into numbered placeholders, whatever characters they happen to hold", () => {
    const [u1, u2] = [randomUUID(), randomUUID()];
    const cursor = (id: string) => Buffer.from(JSON.stringify(["2026-12-14T12:00:00.000Z", id])).toString("base64url");
    // A ticket is 43 base64url characters; about one run in four holds no - or _ and must still not pass for base64.
    const run = (id: string, ticket: string, fill: number) => ({ id, again: [id], next: cursor(id), ticket, xdr: Buffer.alloc(60, fill).toString("base64"), fixed: "same" });
    const out = new ExampleNormalizer().normalize(run(u1, "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQ", 1), run(u2, "QPONMLKJIHGFEDCBAzyxwvutsrqponmlkjihgfedcba", 2));
    const id = "00000000-0000-4000-8000-000000000001";
    expect(out).toEqual({ id, again: [id], next: cursor(id), ticket: "EXAMPLE1".padEnd(43, "A"), xdr: "EXAMPLE1+BASE64+VALUE", fixed: "same" });
    expect(() => new ExampleNormalizer().normalize({ status: "succeeded" }, { status: "failed" })).toThrow(/the runs differ/);
  });

  it("gives every distinct agent token its own placeholder, ten and more of them too", () => {
    // 32 random bytes in base64url are 43 characters, the length of a pat_ secret.
    const tokens = (run: string) => Array.from({ length: 12 }, (_, i) => `pat_${createHash("sha256").update(`${run}:${i}`).digest("base64url")}`);
    const out = new ExampleNormalizer().normalize(tokens("a"), tokens("b"));
    expect(new Set(out).size).toBe(12);
    for (const t of out) expect(t).toMatch(/^pat_EXAMPLE-AGENT-TOKEN-\d{23}$/);
    expect([out[0], out[9]]).toEqual(["pat_EXAMPLE-AGENT-TOKEN-00000000000000000000001", "pat_EXAMPLE-AGENT-TOKEN-00000000000000000000010"]);
  });

  it("writes sorted keys, two-space indent and a trailing newline", () => {
    expect(text.endsWith("}\n")).toBe(true);
    expect(text.startsWith('{\n  "openapi": "3.1.0",\n  "info": {')).toBe(true);
    const written = JSON.parse(text) as Doc;
    expect(Object.keys(written.paths)).toEqual([...Object.keys(written.paths)].sort());
    expect(Object.keys(written.components.schemas)).toEqual([...Object.keys(written.components.schemas)].sort());
  });
});

describe("the document", () => {
  it("has every DASHBOARD_ROUTES entry with its parameters, body schema and a captured example", () => {
    const ids = new Set<string>();
    for (const r of DASHBOARD_ROUTES) {
      const o = op(r.method, r.path);
      expect(o, `${r.method} ${r.path}`).toBeDefined();
      expect(o.summary).toBe(r.summary);
      ids.add(o.operationId);
      for (const name of [...r.path.matchAll(/:([A-Za-z_]+)/g)].map((m) => m[1])) {
        expect(o.parameters, `${r.method} ${r.path} :${name}`).toContainEqual(expect.objectContaining({ name, in: "path", required: true }));
      }
      if (r.body) expect(o.requestBody.content["application/json"].schema.type).toBe("object");
      const success = Object.entries(o.responses).filter(([status]) => status.startsWith("2"));
      expect(success.length, `${r.method} ${r.path} success`).toBeGreaterThan(0);
      for (const [, response] of success) expect(Object.keys((response as Doc).content["application/json"].examples).length).toBeGreaterThan(0);
    }
    expect(ids.size).toBe(DASHBOARD_ROUTES.length);
  });

  it("asks for the Privy identity token on dashboard routes, nothing on public ones, pat_ on /mcp", () => {
    expect(doc.components.securitySchemes.privyIdentityToken).toMatchObject({ type: "http", scheme: "bearer" });
    expect(doc.components.securitySchemes.agentToken).toMatchObject({ type: "http", scheme: "bearer", bearerFormat: "pat_" });
    for (const r of DASHBOARD_ROUTES) {
      expect(op(r.method, r.path).security, `${r.method} ${r.path}`).toEqual(r.auth === "dashboard" ? [{ privyIdentityToken: [] }] : []);
    }
    expect(op("GET", "/v1/events").security).toEqual([{ privyIdentityToken: [] }]);
    expect(op("POST", "/v1/events/ticket").security).toEqual([{ privyIdentityToken: [] }]);
    expect(op("GET", "/v1/events/stream").security).toEqual([]);
    expect(op("POST", "/mcp").security).toEqual([{ agentToken: [] }]);
  });

  it("answers errors in one envelope, with every code of errors.ts and its HTTP status", () => {
    const codes = doc["x-pera-error-codes"] as Record<string, number>;
    expect(codes).toEqual(errorCodeTable());
    expect(codes).toMatchObject({ unauthorized: 401, invalid_identity_token: 401, pat_not_allowed: 403, approval_not_found: 404, approval_state: 409, rate_limited: 429, submit_unknown: 504, invalid_request: 400 });
    for (const [code, status] of Object.entries(codes)) {
      if (code !== "method_not_allowed") expect(statusFor(code), code).toBe(status);
    }
    expect(doc.components.schemas.Error.properties.error.required).toEqual(["code", "message"]);
    for (const r of DASHBOARD_ROUTES) {
      const responses = op(r.method, r.path).responses;
      expect(responses.default).toEqual({ $ref: "#/components/responses/Error" });
      const expected = r.auth === "dashboard" ? ["400", "401", "403"] : ["400"];
      if (r.path.includes(":")) expected.push("404");
      for (const status of expected) expect(responses[status], `${r.method} ${r.path} ${status}`).toBeDefined();
      for (const [status, response] of Object.entries(responses)) {
        if (status === "default" || Number(status) >= 400) expect(resolve(response).content["application/json"].schema).toEqual({ $ref: "#/components/schemas/Error" });
      }
    }
  });

  it("takes request examples only from bodies the schema accepts, and types query examples as their schema does", () => {
    for (const r of DASHBOARD_ROUTES) {
      const o = op(r.method, r.path);
      const refused = o.responses["400"]?.content?.["application/json"]?.examples ?? {};
      for (const label of Object.keys(o.requestBody?.content["application/json"].examples ?? {})) {
        expect(refused[label]?.value.error.code, `${r.method} ${r.path} ${label}`).not.toBe("invalid_request");
      }
      for (const p of o.parameters ?? []) {
        for (const ex of Object.values(p.examples ?? {}) as Doc[]) if (p.schema.type === "integer") expect(Number.isInteger(ex.value), `${r.path} ${p.name}`).toBe(true);
      }
    }
    expect(op("PUT", "/v1/policy").responses["400"].content["application/json"].examples.bridgeDestinationInBody.value.error.code).toBe("invalid_request");
    expect(op("GET", "/v1/operations").parameters.find((p: Doc) => p.name === "limit").examples.firstPage.value).toBe(2);
  });

  it("documents the events routes, every event type on the stream, and /mcp as JSON-RPC over Streamable HTTP", () => {
    expect(op("GET", "/v1/events").responses["200"].content["application/json"].schema).toEqual({ $ref: "#/components/schemas/EventsPage" });
    expect(op("POST", "/v1/events/ticket").responses["200"].content["application/json"].schema).toEqual({ $ref: "#/components/schemas/EventTicket" });
    const stream = op("GET", "/v1/events/stream");
    expect(stream.parameters).toContainEqual(expect.objectContaining({ name: "ticket", in: "query", required: true }));
    expect(stream.responses["200"].content["text/event-stream"].examples.replay.value).toMatch(/^: connected\n\nid: \S+\nevent: \S+\ndata: \{/);
    for (const type of EVENT_TYPES) expect(stream.description).toContain(`\`${type}\``);
    expect(doc.components.schemas.StreamEvent.properties.type.enum).toEqual([...EVENT_TYPES]);

    const mcp = op("POST", "/mcp");
    expect(mcp.requestBody.content["application/json"].schema).toEqual({ $ref: "#/components/schemas/JsonRpcRequest" });
    expect(Object.keys(mcp.requestBody.content["application/json"].examples)).toEqual(expect.arrayContaining(["initialize", "toolsList", "payAsk", "writeDenied"]));
    expect(mcp.responses["200"].content["text/event-stream"].examples.toolsList.value).toMatch(/^event: message\ndata: \{.*"tools":/);
    expect(mcp.responses["401"].content["application/json"].examples.missingToken.value.error.data.code).toBe("token_invalid");
    expect(op("GET", "/mcp").responses["405"]).toBeDefined();
    expect(op("DELETE", "/mcp").responses["405"]).toBeDefined();
  });

  it("describes every approvals answer with a schema converted from zod, sign and swap cards among the examples", () => {
    const expected: Record<string, string> = {
      "GET /v1/approvals": "ApprovalList",
      "GET /v1/approvals/:id": "ApprovalView",
      "POST /v1/approvals/:id/prepare": "PrepareResult",
      "POST /v1/approvals/:id/signatures": "SignaturesResult",
      "POST /v1/approvals/:id/reject": "ApprovalView",
    };
    for (const [key, name] of Object.entries(expected)) {
      const [method, path] = key.split(" ") as [string, string];
      expect(op(method, path).responses["200"].content["application/json"].schema, key).toEqual({ $ref: `#/components/schemas/${name}` });
    }
    // Nested schemas are references to their own components, not copies.
    const card = doc.components.schemas.ApprovalCard;
    expect(card.properties.effects.items).toEqual({ $ref: "#/components/schemas/DecodedEffects" });
    expect(card.properties.facts).toEqual({ $ref: "#/components/schemas/RequestFacts" });
    expect(doc.components.schemas.ApprovalView.properties.card).toEqual({ $ref: "#/components/schemas/ApprovalCard" });
    expect(doc.components.schemas.SignaturesResult.required).toContain("next");
    const cards = op("GET", "/v1/approvals/:id").responses["200"].content["application/json"].examples;
    expect(cards.signCard.value).toMatchObject({ tool: "sign", status: "pending", card: { facts: { tool: "sign", kind: "transaction" }, effects: [{ kind: "transaction" }] } });
    expect(cards.swapCard.value).toMatchObject({ tool: "swap", status: "pending", card: { facts: { tool: "swap", quote: { route: "soroswap" } }, effects: [{ soroban: true }] } });
  });

  it("refuses a captured approval that no longer fits its schema", () => {
    const view = op("GET", "/v1/approvals/:id").responses["200"].content["application/json"].examples.signCard.value;
    const captured = (body: unknown): RecordedExchange => ({ label: "drifted", method: "GET", route: "/v1/approvals/:id", auth: "identity", status: 200, contentType: "application/json", body });
    expect(() => checkAgainstSchemas({ exchanges: [captured(view)] })).not.toThrow();
    expect(() => checkAgainstSchemas({ exchanges: [captured({ ...view, card: { ...view.card, addedLater: true } })] })).toThrow(/"drifted" \(GET \/v1\/approvals\/:id\) does not fit its schema/);
    const { signingRequests: _dropped, ...withoutRequests } = view;
    expect(() => checkAgainstSchemas({ exchanges: [captured(withoutRequests)] })).toThrow(/does not fit its schema/);
  });

  it("resolves every $ref to a component of the document", () => {
    const refs = new Set<string>();
    const visit = (v: unknown): void => {
      if (Array.isArray(v)) return v.forEach(visit);
      if (v === null || typeof v !== "object") return;
      for (const [k, x] of Object.entries(v)) {
        if (k === "$ref" && typeof x === "string") refs.add(x);
        else visit(x);
      }
    };
    visit(doc);
    expect(refs.size).toBeGreaterThan(10);
    for (const r of refs) {
      const [, kind, name] = /^#\/components\/(schemas|responses)\/([A-Za-z0-9]+)$/.exec(r) ?? [];
      expect(kind && name ? doc.components[kind][name] : undefined, r).toBeDefined();
    }
  });

  it("documents /mcp's other answers: 202 for a notification, refusals in the /v1 envelope or as JSON-RPC errors without data.code", () => {
    const mcp = op("POST", "/mcp");
    const either = { oneOf: [{ $ref: "#/components/schemas/Error" }, { $ref: "#/components/schemas/JsonRpcErrorBody" }] };
    const json = (status: string): Doc => mcp.responses[status].content["application/json"];
    expect(mcp.responses["202"]).toEqual({ description: expect.any(String) });
    expect(mcp.requestBody.content["application/json"].examples.notification.value).toEqual({ jsonrpc: "2.0", method: "notifications/initialized" });
    expect(json("400").schema).toEqual(either);
    expect(json("400").examples.malformedJson.value.error.code).toBe("invalid_request");
    expect(json("400").examples.notJsonRpc.value.error).toEqual({ code: -32600, message: expect.any(String) });
    expect(json("406").schema).toEqual({ $ref: "#/components/schemas/JsonRpcErrorBody" });
    expect(json("406").examples.missingAccept.value.error).not.toHaveProperty("data");
    expect(json("413").schema).toEqual({ $ref: "#/components/schemas/Error" });
    expect(json("413").examples.tooLarge.value.error.code).toBe("body_too_large");
    expect(json("415").schema).toEqual(either);
    expect(json("415").examples.formBody.value.error.code).toBe("unsupported_media_type");
    expect(json("415").examples.plainText.value.error).not.toHaveProperty("data");
    expect(json("default").schema).toEqual(either);
    const rpcError = doc.components.schemas.JsonRpcErrorBody.properties.error;
    expect(rpcError.required).toEqual(["code", "message"]);
    // The 2026-07-28 path: the SDK's own details in data (no data.code), and 404 for an unknown method.
    const modern = json("400").examples.modernEnvelopeMissing.value.error;
    expect(modern.data).toEqual(expect.any(Object));
    expect(modern.data).not.toHaveProperty("code");
    expect(rpcError.properties.data.required).toBeUndefined();
    expect(json("404").schema).toEqual({ $ref: "#/components/schemas/JsonRpcErrorBody" });
    expect(json("404").examples.modernUnknownMethod.value.error).toEqual({ code: -32601, message: expect.any(String) });
  });

  it("keeps no random value of the capture: ids, tokens and keys are placeholders", () => {
    const uuids = text.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g) ?? [];
    expect(uuids.length).toBeGreaterThan(0);
    expect(uuids.filter((u) => !u.startsWith("00000000-0000-4000-8000-"))).toEqual([]);
    expect((text.match(/pat_[A-Za-z0-9_-]{43}/g) ?? []).filter((t) => !t.startsWith("pat_EXAMPLE-AGENT-TOKEN-"))).toEqual([]);
    expect(text).not.toContain("fake-identity-token");
  });
});
