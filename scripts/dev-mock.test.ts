/**
 * The dev mock over real HTTP, as the dashboard and an MCP client meet it: the fake identity token on
 * /v1, a card approved with /__dev/sign, an assistant's call that reaches the stream, the pat_ token
 * in an MCP client, and time moved so the fake relayer mints a bridge.
 */
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { TEST_DEMO_CONTRACT_ID } from "@pera/api/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parseCli, tokensFile, writeTokensFile } from "./lib/dev-mock/cli";
import { DEFAULT_MINT_DELAY_MS } from "./lib/dev-mock/relayer";
import { startDevMock, type DevMock } from "./lib/dev-mock/server";

let mock: DevMock;

beforeAll(async () => {
  mock = await startDevMock({ port: 0, clock: "frozen" });
}, 60_000);

afterAll(async () => {
  await mock?.close();
});

interface Answer<T> {
  status: number;
  body: T;
}

async function call<T = Record<string, unknown>>(method: string, path: string, opts: { body?: unknown; token?: string | null } = {}): Promise<Answer<T>> {
  const token = opts.token === undefined ? mock.seeded.owner.identityToken : opts.token;
  const headers: Record<string, string> = {};
  if (token !== null) headers.authorization = `Bearer ${token}`;
  if (opts.body !== undefined) headers["content-type"] = "application/json";
  const res = await fetch(`${mock.url}${path}`, { method, headers, ...(opts.body === undefined ? {} : { body: JSON.stringify(opts.body) }) });
  return { status: res.status, body: (await res.json()) as T };
}

interface Card {
  id: string;
  status: string;
  step: number;
  signingRequests: Array<{ hashHex: string }>;
  next?: boolean;
}

/** The dashboard's approval: prepare, sign each request through /__dev/sign, send the signatures; again for a next step. */
async function approve(id: string): Promise<Card> {
  let card = (await call<{ approval: Card; refreshed: boolean }>("POST", `/v1/approvals/${id}/prepare`)).body.approval;
  for (let round = 0; round < 6 && card.status === "awaiting_signature"; round++) {
    const signatures: string[] = [];
    for (const r of card.signingRequests) {
      const signed = await call<{ signature: string }>("POST", "/__dev/sign", { body: { hashHex: r.hashHex }, token: null });
      expect(signed.status).toBe(200);
      signatures.push(signed.body.signature);
    }
    const sent = await call<Card>("POST", `/v1/approvals/${id}/signatures`, { body: { signatures } });
    expect(sent.status).toBe(200);
    card = sent.body;
  }
  return card;
}

/** A request to the mock's socket with the Host header a browser would send for `host` (fetch always sends the URL's own). */
function withHost(method: string, path: string, host: string, body?: unknown): Promise<Answer<{ error?: { code: string } }>> {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const headers: Record<string, string> = { host, ...(payload === undefined ? {} : { "content-type": "application/json" }) };
    const req = httpRequest({ host: "127.0.0.1", port: mock.port, method, path, headers }, (res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => (text += chunk));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: JSON.parse(text) as { error?: { code: string } } }));
    });
    req.on("error", reject);
    req.end(payload);
  });
}

/** SSE frames from a stream body until `done` accepts one (or the time is up). */
async function readUntil(body: ReadableStream<Uint8Array>, done: (frame: { event: string; data: Record<string, unknown> }) => boolean, timeoutMs = 10_000) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const deadline = Date.now() + timeoutMs;
  try {
    while (Date.now() < deadline) {
      const { value, done: ended } = await reader.read();
      if (ended) break;
      buffer += decoder.decode(value, { stream: true });
      let cut: number;
      while ((cut = buffer.indexOf("\n\n")) >= 0) {
        const raw = buffer.slice(0, cut);
        buffer = buffer.slice(cut + 2);
        const event = /^event: (.+)$/m.exec(raw)?.[1];
        const data = /^data: (.+)$/m.exec(raw)?.[1];
        if (event && data) {
          const frame = { event, data: JSON.parse(data) as Record<string, unknown> };
          if (done(frame)) return frame;
        }
      }
    }
    return null;
  } finally {
    reader.releaseLock();
  }
}

describe("pnpm dev:mock", () => {
  it("listens on 127.0.0.1 and serves /v1/me to the printed fake identity token", async () => {
    // The socket itself: a 0.0.0.0 bind also answers 127.0.0.1, so the URL alone would not show it.
    const bound = mock.world.app.server.address();
    expect(typeof bound === "object" && bound !== null ? bound.address : bound).toBe("127.0.0.1");
    expect(new URL(mock.url).hostname).toBe("127.0.0.1");
    const me = await call<{ wallet: { address: string }; balances: { classic: Array<{ code: string; amount: string }> } }>("GET", "/v1/me");
    expect(me.status).toBe(200);
    expect(me.body.wallet.address).toBe(mock.seeded.owner.address);
    const usdc = me.body.balances.classic.find((b) => b.code === "USDC");
    expect(usdc?.amount).toBe("200000000");

    expect((await call("GET", "/v1/me", { token: null })).status).toBe(401);
    // The assistant's token never opens the dashboard API.
    expect((await call("GET", "/v1/me", { token: mock.seeded.agents[0]!.token })).status).toBe(403);
  });

  it("approves the seeded pay card: prepare, /__dev/sign, signatures, succeeded", async () => {
    const before = await call<Card>("GET", `/v1/approvals/${mock.seeded.cards.pay}`);
    expect(before.body.status).toBe("pending");
    const done = await approve(mock.seeded.cards.pay);
    expect(done.status).toBe("succeeded");
  });

  it("an /__dev/agent-call opens a card that reaches the dashboard over SSE", async () => {
    const ticket = await call<{ ticket: string; expiresAt: string }>("POST", "/v1/events/ticket");
    expect(ticket.status).toBe(200);
    const abort = new AbortController();
    const stream = await fetch(`${mock.url}/v1/events/stream?ticket=${encodeURIComponent(ticket.body.ticket)}`, { signal: abort.signal });
    try {
      expect(stream.status).toBe(200);
      expect(stream.headers.get("content-type")).toContain("text/event-stream");
      const answer = await call<{ isError: boolean; result: { status: string; approval_id: string } }>("POST", "/__dev/agent-call", {
        token: null,
        body: {
          tool: "write",
          arguments: { contract_id: TEST_DEMO_CONTRACT_ID, function: "ping", args: { note: "from the test" }, reason: "Check the demo contract" },
        },
      });
      expect(answer.status).toBe(200);
      expect(answer.body.isError).toBe(false);
      expect(answer.body.result.status).toBe("pending_approval");
      const frame = await readUntil(stream.body!, (f) => f.event === "approval.requested" && (f.data.payload as { approvalId?: string }).approvalId === answer.body.result.approval_id);
      expect(frame?.data).toMatchObject({ type: "approval.requested", payload: { tool: "write", approvalId: answer.body.result.approval_id } });
    } finally {
      abort.abort();
    }
    // The ticket worked once.
    const again = await fetch(`${mock.url}/v1/events/stream?ticket=${encodeURIComponent(ticket.body.ticket)}`);
    expect(again.status).toBe(401);
    await again.body?.cancel();
  });

  it("the printed pat_ token connects an MCP client over Streamable HTTP", async () => {
    const client = new Client({ name: "dev-mock-test", version: "0.0.0" }, { capabilities: {} });
    const token = mock.seeded.agents[0]!.token;
    await client.connect(new StreamableHTTPClientTransport(new URL(`${mock.url}/mcp`), { authProvider: { token: async () => token } }));
    try {
      const { tools } = await client.listTools();
      expect(tools.map((t) => t.name).sort()).toEqual(["approval_status", "bridge", "pay", "sign", "swap", "wallet", "write"]);
    } finally {
      await client.close();
    }
  });

  it("time moved with /__dev/clock lets the fake relayer mint the approved bridge", async () => {
    const done = await approve(mock.seeded.cards.bridge);
    expect(done.status).toBe("succeeded");
    const moved = await call<{ jobs: { minted: number; notified: number }; offsetMs: number }>("POST", "/__dev/clock", { token: null, body: { advanceMs: DEFAULT_MINT_DELAY_MS } });
    expect(moved.status).toBe(200);
    expect(moved.body.jobs).toMatchObject({ minted: 1, notified: 1 });
    const events = await call<{ items: Array<{ type: string; payload: { status?: string } }> }>("GET", "/v1/events?limit=500");
    expect(events.body.items.find((e) => e.type === "bridge.minted")?.payload.status).toBe("minted");
  });

  it("/__dev/state lists the fake tokens and the cards; bad bodies get the API's error envelope", async () => {
    const state = await call<{ fake: boolean; owner: { identityToken: string }; agents: Array<{ name: string; token: string }>; approvals: unknown[] }>("GET", "/__dev/state", { token: null });
    expect(state.body.fake).toBe(true);
    expect(state.body.owner.identityToken).toBe(mock.seeded.owner.identityToken);
    expect(state.body.agents.map((a) => a.name)).toEqual(["Claude Code", "Hermes"]);
    const bad = await call<{ error: { code: string } }>("POST", "/__dev/sign", { token: null, body: { hashHex: "abc" } });
    expect(bad.status).toBe(400);
    expect(bad.body.error.code).toBe("invalid_request");
  });

  it("/__dev answers only Host 127.0.0.1:<port> or localhost:<port>, so a DNS-rebound page gets 403", async () => {
    const rebound = `rebind.attacker.example:${mock.port}`;
    const state = await withHost("GET", "/__dev/state", rebound);
    expect(state).toEqual({ status: 403, body: { error: { code: "host_not_allowed", message: expect.any(String) } } });
    expect((await withHost("POST", "/__dev/sign", rebound, { hashHex: "ab".repeat(32) })).status).toBe(403);
    // The router decodes the path; the check follows the route, not the raw URL.
    expect((await withHost("GET", "/%5F%5Fdev/state", rebound)).status).toBe(403);
    expect((await withHost("GET", "/__dev/state", `127.0.0.1:${mock.port + 1}`)).status).toBe(403);
    for (const host of [`127.0.0.1:${mock.port}`, `localhost:${mock.port}`]) {
      expect((await withHost("GET", "/__dev/state", host)).status, host).toBe(200);
    }
  });
});

describe("dev:mock command line", () => {
  it("reads PORT, DASHBOARD_ORIGINS, --frozen and --write-tokens", () => {
    expect(parseCli([], {})).toEqual({ port: 8787, dashboardOrigins: ["http://localhost:5173"], clock: "live", writeTokens: null, help: false });
    expect(parseCli(["--frozen", "--write-tokens", ".env.mock"], { PORT: "0", DASHBOARD_ORIGINS: "http://localhost:5173, http://127.0.0.1:4173" })).toEqual({
      port: 0,
      dashboardOrigins: ["http://localhost:5173", "http://127.0.0.1:4173"],
      clock: "frozen",
      writeTokens: ".env.mock",
      help: false,
    });
    expect(() => parseCli([], { PORT: "eighty" })).toThrow(/PORT/);
    expect(() => parseCli(["--write-tokens"], {})).toThrow();
    expect(() => parseCli(["--unknown"], {})).toThrow();
  });

  it("writes the fake tokens only when asked, readable by the owner alone", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pera-dev-mock-"));
    try {
      const file = join(dir, ".env.mock");
      await writeTokensFile(file, mock);
      expect((await stat(file)).mode & 0o777).toBe(0o600);
      const text = await readFile(file, "utf8");
      expect(text).toBe(tokensFile(mock));
      expect(text).toContain(`PERA_DEV_IDENTITY_TOKEN=${mock.seeded.owner.identityToken}\n`);
      expect(text).toContain(`PERA_TOKEN=${mock.seeded.agents[0]!.token}\n`);
      expect(text).toContain(`PERA_API_URL=${mock.url}\n`);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
