import type { LookupOptions } from "node:dns";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { isPeraError } from "@pera/core";
import { afterEach, describe, expect, it } from "vitest";
import { isTruncated, readBody } from "./body";
import { checkPayUrl, createGuardedFetch, createGuardedLookup, isGuardedFetch, type GuardedFetch, type Resolver } from "./guardedFetch";

interface TestServer {
  port: number;
  hits: IncomingMessage[];
  close(): Promise<void>;
}

const open: Array<{ close(): Promise<void> }> = [];
afterEach(async () => {
  while (open.length) await open.pop()!.close();
});

async function serve(handler: (req: IncomingMessage, res: ServerResponse) => void): Promise<TestServer> {
  const hits: IncomingMessage[] = [];
  const server = createServer((req, res) => {
    hits.push(req);
    handler(req, res);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const s: TestServer = {
    port: (server.address() as AddressInfo).port,
    hits,
    close: () =>
      new Promise<void>((r) => {
        server.closeAllConnections();
        server.close(() => r());
      }),
  };
  open.push(s);
  return s;
}

function guarded(opts: Partial<Parameters<typeof createGuardedFetch>[0]> = {}): GuardedFetch {
  const f = createGuardedFetch({ timeoutMs: 2000, maxBodyBytes: 1024, ...opts });
  open.push(f);
  return f;
}

/** Resolver that answers every name with fixed addresses and counts the calls. */
function resolverOf(...addresses: string[]): Resolver & { calls: string[] } {
  const calls: string[] = [];
  const r = async (host: string) => {
    calls.push(host);
    return addresses.map((address) => ({ address, family: address.includes(":") ? 6 : 4 }));
  };
  return Object.assign(r, { calls });
}

async function errorOf(p: Promise<unknown>) {
  try {
    await p;
  } catch (e) {
    return e;
  }
  throw new Error("expected a rejection");
}

const blockedAt = (e: unknown) => (isPeraError(e) && e.code === "pay_url_blocked" ? e.details?.stage : `not blocked: ${String(e)}`);

describe("checkPayUrl (request phase, nothing sent)", () => {
  it.each([
    ["http://pay.example/x", "scheme"],
    ["ftp://pay.example/x", "scheme"],
    ["https://pay.example:8443/x", "port"],
    ["https://user:pw@pay.example/x", "credentials"],
    ["https://10.0.0.1/x", "address"],
    ["https://127.1/x", "address"],
    ["https://0x7f000001/x", "address"],
    ["https://2130706433/x", "address"],
    ["https://0177.0.0.1/x", "address"],
    ["https://169.254.169.254/latest/meta-data/", "address"],
    ["https://[::1]/x", "address"],
    ["https://[::ffff:7f00:1]/x", "address"],
    ["https://[fd00::1]/x", "address"],
    ["https://[64:ff9b::a9fe:a9fe]/x", "address"],
    ["https://localhost/x", "localhost"],
    ["https://api.localhost/x", "localhost"],
    ["https://intranet/x", "single_label_host"],
    ["not a url", "invalid_url"],
  ])("blocks %s (%s)", (url, reason) => {
    const e = (() => {
      try {
        checkPayUrl(url);
      } catch (err) {
        return err;
      }
      return null;
    })();
    expect(isPeraError(e) && e.code).toBe("pay_url_blocked");
    expect(isPeraError(e) && e.details).toMatchObject({ stage: "url", reason });
  });

  it("allows public https URLs on 443", () => {
    expect(checkPayUrl("https://stellar.org/x402-demo/api/protected/testnet").host).toBe("stellar.org");
    expect(checkPayUrl("https://demo.rail402.dev:443/weather?city=Ankara").host).toBe("demo.rail402.dev");
    expect(checkPayUrl("https://[2606:4700:4700::1111]/").hostname).toBe("[2606:4700:4700::1111]");
  });

  it("opens http, any port and loopback for exactly the allowed host", () => {
    expect(checkPayUrl("http://127.0.0.1:4021/w", { allowHttpHost: "127.0.0.1:4021" }).port).toBe("4021");
    expect(checkPayUrl("http://localhost:4021/w", { allowHttpHost: "localhost:4021" }).hostname).toBe("localhost");
    expect(() => checkPayUrl("http://127.0.0.1:4022/w", { allowHttpHost: "127.0.0.1:4021" })).toThrow(/https/);
    expect(() => checkPayUrl("http://10.0.0.1:4021/w", { allowHttpHost: "10.0.0.1:4021" })).toThrow(/public/);
    expect(() => checkPayUrl("https://x", { allowHttpHost: "a/b" })).toThrow(/host\[:port\]/);
  });
});

describe("guarded fetch: addresses are checked when connecting", () => {
  it("blocks a name that resolves to a private address, before any socket", async () => {
    const lookup = resolverOf("10.0.0.7");
    const f = guarded({ lookup });
    const e = await errorOf(f("https://pay.example/x"));
    expect(blockedAt(e)).toBe("connect");
    expect(isPeraError(e) && e.details).toMatchObject({ reason: "address", address: "10.0.0.7" });
    expect(lookup.calls).toEqual(["pay.example"]);
  });

  it.each([["fd00::1"], ["::1"], ["::ffff:10.0.0.7"], ["64:ff9b::a00:7"], ["169.254.169.254"], ["100.64.1.1"]])("blocks %s", async (address) => {
    const f = guarded({ lookup: resolverOf(address) });
    expect(blockedAt(await errorOf(f("https://pay.example/x")))).toBe("connect");
  });

  it("blocks a host whose answer mixes public and private addresses", async () => {
    const f = guarded({ lookup: resolverOf("93.184.216.34", "10.0.0.7") });
    expect(blockedAt(await errorOf(f("https://pay.example/x")))).toBe("connect");
  });

  it("connects to the allowed local host through its name, loopback only", async () => {
    const s = await serve((_req, res) => res.end("hello"));
    const host = `pay.test:${s.port}`;
    const ok = guarded({ allowHttpHost: host, lookup: resolverOf("127.0.0.1") });
    const res = await ok(`http://${host}/x`);
    expect(await res.text()).toBe("hello");
    expect(s.hits).toHaveLength(1);

    const priv = guarded({ allowHttpHost: host, lookup: resolverOf("10.0.0.7") });
    expect(blockedAt(await errorOf(priv(`http://${host}/x`)))).toBe("connect");
    expect(blockedAt(await errorOf(priv(`http://other.test:${s.port}/x`)))).toBe("url");
    expect(s.hits).toHaveLength(1);
  });

  it("hands public addresses to the socket as getaddrinfo would", async () => {
    const lookup = createGuardedLookup(resolverOf("93.184.216.34", "2606:4700:4700::1111"), {});
    const call = (options: LookupOptions) =>
      new Promise<unknown[]>((resolve) => lookup("pay.example", options, (err, address, family) => resolve([err, address, family])));
    expect(await call({ all: true })).toEqual([null, [{ address: "93.184.216.34", family: 4 }, { address: "2606:4700:4700::1111", family: 6 }], undefined]);
    expect(await call({ family: 6 })).toEqual([null, "2606:4700:4700::1111", 6]);
    const [err] = await call({ family: 4, all: false });
    expect(err).toBeNull();
    const [none] = await new Promise<unknown[]>((resolve) =>
      createGuardedLookup(resolverOf("93.184.216.34"), {})("pay.example", { family: 6 }, (e, a) => resolve([e, a])),
    );
    expect((none as { code?: string }).code).toBe("ENOTFOUND");
  });
});

describe("guarded fetch: responses", () => {
  it.each([301, 302, 303, 307, 308])("refuses a %i redirect", async (status) => {
    const s = await serve((_req, res) => {
      res.writeHead(status, { location: "http://169.254.169.254/" });
      res.end();
    });
    const f = guarded({ allowHttpHost: `127.0.0.1:${s.port}` });
    const e = await errorOf(f(`http://127.0.0.1:${s.port}/x`));
    expect(blockedAt(e)).toBe("response");
    expect(isPeraError(e) && e.details).toMatchObject({ reason: "redirect", status });
    expect(s.hits).toHaveLength(1);
  });

  it("errors on a 402 body above the cap and cuts other bodies at the cap", async () => {
    const big = "x".repeat(5000);
    const s = await serve((req, res) => {
      res.writeHead(req.url === "/402" ? 402 : 200, { "content-type": "text/plain" });
      res.end(req.url === "/exact" ? "y".repeat(1024) : big);
    });
    const f = guarded({ allowHttpHost: `127.0.0.1:${s.port}` });
    const base = `http://127.0.0.1:${s.port}`;

    const e = await errorOf((await f(`${base}/402`)).text());
    expect(isPeraError(e) && e.code).toBe("pay_body_too_large");

    const cut = await f(`${base}/200`);
    expect(await cut.text()).toHaveLength(1024);
    expect(isTruncated(cut)).toBe(true);

    const exact = await f(`${base}/exact`);
    const read = await readBody(exact, { maxBytes: 4096, overflow: "truncate" });
    expect(read).toMatchObject({ truncated: false });
    expect(read.bytes.byteLength).toBe(1024);

    const forced = await f(`${base}/402`, { overflow: "truncate" });
    expect(await forced.text()).toHaveLength(1024);
  });

  it("times out", async () => {
    const s = await serve((_req, res) => {
      setTimeout(() => res.end("late"), 1000);
    });
    const f = guarded({ allowHttpHost: `127.0.0.1:${s.port}`, timeoutMs: 100 });
    const e = await errorOf(f(`http://127.0.0.1:${s.port}/slow`));
    expect(isPeraError(e) && e.code).toBe("pay_timeout");
  });

  it("takes Request objects apart (undici refuses the global class) and keeps their headers", async () => {
    const s = await serve((req, res) => res.end(String(req.headers["payment-signature"])));
    const f = guarded({ allowHttpHost: `127.0.0.1:${s.port}` });
    const res = await f(new Request(`http://127.0.0.1:${s.port}/x`, { headers: { "PAYMENT-SIGNATURE": "abc" } }));
    expect(await res.text()).toBe("abc");
  });

  it("sends GET only", async () => {
    const f = guarded();
    const e = await errorOf(f("https://pay.example/x", { method: "POST" }));
    expect(isPeraError(e) && e.code).toBe("pay_method_not_allowed");
  });

  it("reports connection failures", async () => {
    const s = await serve((_req, res) => res.end());
    const port = s.port;
    await s.close();
    open.pop();
    const f = guarded({ allowHttpHost: `127.0.0.1:${port}` });
    const e = await errorOf(f(`http://127.0.0.1:${port}/x`));
    expect(isPeraError(e) && e.code).toBe("pay_fetch_failed");
  });
});

describe("guarded fetch: test transport", () => {
  it("keeps every rule around a recorded transport", async () => {
    const seen: string[] = [];
    const transport = async (url: URL) => {
      seen.push(url.href);
      return url.pathname === "/r" ? new Response(null, { status: 302, headers: { location: "https://x.example/" } }) : new Response("recorded");
    };
    const pub = guarded({ transport, lookup: resolverOf("93.184.216.34") });
    expect(await (await pub("https://pay.example/ok")).text()).toBe("recorded");
    expect(blockedAt(await errorOf(pub("https://pay.example/r")))).toBe("response");
    expect(blockedAt(await errorOf(pub("http://pay.example/ok")))).toBe("url");

    const priv = guarded({ transport, lookup: resolverOf("192.168.0.10") });
    expect(blockedAt(await errorOf(priv("https://pay.example/ok")))).toBe("connect");
    expect(seen).toEqual(["https://pay.example/ok", "https://pay.example/r"]);
  });

  it("marks guarded fetches", () => {
    expect(isGuardedFetch(guarded())).toBe(true);
    expect(isGuardedFetch(fetch)).toBe(false);
  });
});
