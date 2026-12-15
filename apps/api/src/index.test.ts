import { EventEmitter, once } from "node:events";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import net, { type AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AppContext } from "./context";
import { parseApiEnv, type ApiEnv } from "./env";
import type { Authenticators } from "./http/types";
import { exitOnSignals, isEntryPoint, startApi, type ApiFactories } from "./index";
import type { Jobs } from "./jobs";
import { fakeServices } from "./testing";

const env = (port = 0): ApiEnv => ({ ...parseApiEnv({ NODE_ENV: "test", HOST: "127.0.0.1" }), PORT: port });

/** startApi over recording fakes: the order of every step lands in `calls`. */
function harness(fail: { startup?: Error; jobsStop?: Error } = {}) {
  const calls: string[] = [];
  const log = { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() };
  const ctx = { log } as unknown as AppContext;
  const services = fakeServices();
  const auth: Authenticators = { dashboard: vi.fn(), agent: vi.fn() };
  let app: FastifyInstance | undefined;
  const jobs: Jobs = {
    startup: vi.fn(async () => {
      calls.push("jobs.startup");
      if (fail.startup) throw fail.startup;
    }),
    start: vi.fn(() => {
      calls.push(app?.server.listening ? "jobs.start (listening)" : "jobs.start (not listening)");
    }),
    stop: vi.fn(async () => {
      calls.push("jobs.stop");
      if (fail.jobsStop) throw fail.jobsStop;
    }),
  };
  const factories: Partial<ApiFactories> = {
    createContext: async () => (calls.push("createContext"), ctx),
    closeContext: async (c) => {
      expect(c).toBe(ctx);
      calls.push(app?.server.listening ? "closeContext (server still up)" : "closeContext");
    },
    createServices: (c) => (expect(c).toBe(ctx), calls.push("createServices"), services),
    createJobs: (c, s) => (expect([c, s]).toEqual([ctx, services]), calls.push("createJobs"), jobs),
    createAuthenticators: (c) => (expect(c).toBe(ctx), calls.push("createAuthenticators"), auth),
    buildServer: async (deps) => {
      expect(deps).toEqual({ ctx, services, auth });
      calls.push("buildServer");
      app = Fastify();
      app.get("/health", async () => ({ ok: true }));
      return app;
    },
  };
  return { calls, ctx, log, jobs, factories, app: () => app };
}

describe("startApi", () => {
  it("runs the startup pass before it listens, and starts the jobs once it does", async () => {
    const h = harness();
    const api = await startApi(env(), h.factories);
    expect(h.calls).toEqual(["createContext", "createServices", "createJobs", "jobs.startup", "createAuthenticators", "buildServer", "jobs.start (listening)"]);
    const port = (api.app.server.address() as AddressInfo).port;
    expect(await (await fetch(`http://127.0.0.1:${port}/health`)).json()).toEqual({ ok: true });
    expect(h.log.info).toHaveBeenCalledWith(expect.objectContaining({ network: "stellar:testnet" }), "pera api listening");

    await api.stop();
    expect(h.calls.slice(-2)).toEqual(["jobs.stop", "closeContext"]);
    expect(api.app.server.listening).toBe(false);
    // Idempotent.
    await api.stop();
    expect(h.jobs.stop).toHaveBeenCalledTimes(1);
  });

  it("never serves when the startup pass fails, and closes the context", async () => {
    const h = harness({ startup: new Error("reconcile failed") });
    await expect(startApi(env(), h.factories)).rejects.toThrow("reconcile failed");
    expect(h.calls).toEqual(["createContext", "createServices", "createJobs", "jobs.startup", "closeContext"]);
    expect(h.app()).toBeUndefined();
  });

  it("closes the server and the context when it cannot listen, without starting the jobs", async () => {
    const blocker = net.createServer();
    blocker.listen(0, "127.0.0.1");
    await once(blocker, "listening");
    try {
      const h = harness();
      await expect(startApi(env((blocker.address() as AddressInfo).port), h.factories)).rejects.toThrow(/EADDRINUSE/);
      expect(h.calls.at(-1)).toBe("closeContext");
      expect(h.jobs.start).not.toHaveBeenCalled();
    } finally {
      blocker.close();
    }
  });

  it("stops every part even when one fails, and reports the first failure", async () => {
    const h = harness({ jobsStop: new Error("job stuck") });
    const api = await startApi(env(), h.factories);
    await expect(api.stop()).rejects.toThrow("job stuck");
    expect(api.app.server.listening).toBe(false);
    expect(h.calls.at(-1)).toBe("closeContext");
  });
});

describe("exitOnSignals", () => {
  afterEach(() => vi.useRealTimers());

  function setup(stop: () => Promise<void>) {
    const signals = new EventEmitter();
    const exit = vi.fn();
    const log = { info: vi.fn(), error: vi.fn() };
    const api = { ctx: { log } as unknown as AppContext, stop: vi.fn(stop) };
    exitOnSignals(api, { exit, signals, timeoutMs: 1_000 });
    return { signals, exit, log, api };
  }

  it.each(["SIGTERM", "SIGINT"] as const)("stops the API on %s and exits 0", async (signal) => {
    const s = setup(async () => {});
    s.signals.emit(signal);
    await vi.waitFor(() => expect(s.exit).toHaveBeenCalledWith(0));
    expect(s.api.stop).toHaveBeenCalledTimes(1);
    expect(s.log.info).toHaveBeenCalledWith({ signal }, "shutting down");
  });

  it("exits 1 when stopping fails", async () => {
    const s = setup(async () => Promise.reject(new Error("db close failed")));
    s.signals.emit("SIGTERM");
    await vi.waitFor(() => expect(s.exit).toHaveBeenCalledWith(1));
    expect(s.log.error).toHaveBeenCalledWith({ code: undefined, err: "db close failed" }, "shutdown failed");
  });

  it("exits 1 when stopping takes longer than the timeout", async () => {
    vi.useFakeTimers();
    const s = setup(() => new Promise<void>(() => {}));
    s.signals.emit("SIGTERM");
    await vi.advanceTimersByTimeAsync(999);
    expect(s.exit).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(s.exit).toHaveBeenCalledWith(1);
    expect(s.log.error).toHaveBeenCalledWith({ timeoutMs: 1_000 }, "shutdown timed out");
  });

  it("starts one shutdown however many signals arrive", async () => {
    vi.useFakeTimers();
    const s = setup(async () => {});
    s.signals.emit("SIGTERM");
    s.signals.emit("SIGINT");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(s.api.stop).toHaveBeenCalledTimes(1);
    // The timeout was cleared once the stop finished.
    expect(s.exit.mock.calls).toEqual([[0]]);
  });
});

describe("isEntryPoint", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  function script(): { file: string; url: string; dir: string } {
    const dir = mkdtempSync(path.join(os.tmpdir(), "pera-entry-"));
    dirs.push(dir);
    const file = path.join(dir, "main.ts");
    writeFileSync(file, "export {};\n");
    return { file, url: pathToFileURL(file).href, dir };
  }

  it("matches the started script, with or without its extension or through a symlink", () => {
    const { file, url, dir } = script();
    expect(isEntryPoint(url, file)).toBe(true);
    expect(isEntryPoint(url, file.replace(/\.ts$/, ""))).toBe(true);
    expect(isEntryPoint(url, path.relative(process.cwd(), file))).toBe(true);
    const link = path.join(dir, "linked.ts");
    symlinkSync(file, link);
    expect(isEntryPoint(url, link)).toBe(true);
  });

  it("does not match another script or a missing one", () => {
    const { url, dir } = script();
    expect(isEntryPoint(url, path.join(dir, "other.ts"))).toBe(false);
    expect(isEntryPoint(url, undefined)).toBe(false);
    expect(isEntryPoint(url, "")).toBe(false);
  });

  it("is false for the test runner, so importing the module starts nothing", async () => {
    expect(isEntryPoint(new URL("./index.ts", import.meta.url).href, process.argv[1])).toBe(false);
    const before = process.listenerCount("SIGTERM");
    vi.resetModules();
    await import("./index");
    expect(process.listenerCount("SIGTERM")).toBe(before);
  });
});
