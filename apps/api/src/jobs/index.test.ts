import { PeraError } from "@pera/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppContext } from "../context";
import type { Services } from "../services/types";
import { fakeServices } from "../testing";
import { notifyBridgeTransfers } from "./bridge";
import { createJobs, JOB_INTERVALS_MS } from "./index";

vi.mock("./bridge", () => ({ notifyBridgeTransfers: vi.fn(async () => 0) }));
const bridge = vi.mocked(notifyBridgeTransfers);

/** A promise the test settles by hand. */
function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function setup(overrides: { grantsExpire?: () => Promise<number>; approvalsExpire?: () => Promise<number>; resolveUnknown?: () => Promise<number>; reconcile?: () => Promise<void> } = {}) {
  const log = { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() };
  const ctx = { log } as unknown as AppContext;
  const grantsExpire = vi.fn(overrides.grantsExpire ?? (async () => 0));
  const approvalsExpire = vi.fn(overrides.approvalsExpire ?? (async () => 0));
  const resolveUnknown = vi.fn(overrides.resolveUnknown ?? (async () => 0));
  const reconcile = vi.fn(overrides.reconcile ?? (async () => {}));
  const services: Services = fakeServices({
    grants: { expire: grantsExpire },
    approvals: { expire: approvalsExpire, resolveUnknown, reconcile },
  });
  return { ctx, log, services, grantsExpire, approvalsExpire, resolveUnknown, reconcile };
}

describe("createJobs", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    bridge.mockReset();
    bridge.mockImplementation(async () => 0);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  describe("startup", () => {
    it("ends expired grants, then reconciles approvals, and starts no timer", async () => {
      const s = setup();
      const order: string[] = [];
      s.grantsExpire.mockImplementation(async () => (order.push("grants.expire"), 2));
      s.reconcile.mockImplementation(async () => void order.push("approvals.reconcile"));
      await createJobs(s.ctx, s.services).startup();
      expect(order).toEqual(["grants.expire", "approvals.reconcile"]);
      expect(s.log.info).toHaveBeenCalledWith({ grantsEnded: 2 }, expect.any(String));
      await vi.advanceTimersByTimeAsync(60_000);
      expect(s.grantsExpire).toHaveBeenCalledTimes(1);
      expect(bridge).not.toHaveBeenCalled();
    });

    it("propagates a grant expiry failure and does not reconcile", async () => {
      const s = setup({ grantsExpire: async () => Promise.reject(new PeraError("db_unavailable", "down")) });
      await expect(createJobs(s.ctx, s.services).startup()).rejects.toMatchObject({ code: "db_unavailable" });
      expect(s.reconcile).not.toHaveBeenCalled();
    });

    it("propagates a reconciliation failure", async () => {
      const s = setup({ reconcile: async () => Promise.reject(new PeraError("stellar_unavailable", "rpc down")) });
      await expect(createJobs(s.ctx, s.services).startup()).rejects.toMatchObject({ code: "stellar_unavailable" });
      expect(s.grantsExpire).toHaveBeenCalledTimes(1);
    });
  });

  describe("start", () => {
    it("runs each job on its own interval", async () => {
      const s = setup();
      const jobs = createJobs(s.ctx, s.services);
      jobs.start();
      await vi.advanceTimersByTimeAsync(4_999);
      expect(bridge).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(bridge).toHaveBeenCalledTimes(1);
      expect(bridge).toHaveBeenCalledWith(s.ctx, s.services);

      await vi.advanceTimersByTimeAsync(10_000); // t = 15 s
      expect(s.approvalsExpire).toHaveBeenCalledTimes(1);
      expect(s.grantsExpire).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(15_000); // t = 30 s
      expect(s.grantsExpire).toHaveBeenCalledTimes(1);
      expect(s.resolveUnknown).toHaveBeenCalledTimes(1);
      expect(s.approvalsExpire).toHaveBeenCalledTimes(2);
      expect(bridge).toHaveBeenCalledTimes(6);
      expect(s.reconcile).not.toHaveBeenCalled();
      await jobs.stop();
    });

    it("uses the documented intervals", () => {
      expect(JOB_INTERVALS_MS).toEqual({ "grants.expire": 30_000, "approvals.expire": 15_000, "approvals.resolveUnknown": 30_000, "bridge.notify": 5_000 });
    });

    it("never overlaps a job with itself: a tick during a run is skipped", async () => {
      const run = deferred<number>();
      const s = setup({ grantsExpire: () => run.promise });
      const jobs = createJobs(s.ctx, s.services);
      jobs.start();
      await vi.advanceTimersByTimeAsync(30_000 * 3);
      expect(s.grantsExpire).toHaveBeenCalledTimes(1);
      // The other jobs are not held up by it.
      expect(s.approvalsExpire).toHaveBeenCalledTimes(6);
      run.resolve(0);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(s.grantsExpire).toHaveBeenCalledTimes(2);
      await jobs.stop();
    });

    it("logs a failed run with its code and runs the job again on the next tick", async () => {
      const s = setup();
      s.approvalsExpire.mockRejectedValueOnce(new PeraError("rpc_error", "Soroban RPC timed out"));
      const jobs = createJobs(s.ctx, s.services);
      jobs.start();
      await vi.advanceTimersByTimeAsync(15_000);
      expect(s.log.error).toHaveBeenCalledWith({ job: "approvals.expire", code: "rpc_error", err: "Soroban RPC timed out" }, "job failed");
      await vi.advanceTimersByTimeAsync(15_000);
      expect(s.approvalsExpire).toHaveBeenCalledTimes(2);
      expect(s.log.error).toHaveBeenCalledTimes(1);
      await jobs.stop();
    });

    it("survives a job that throws synchronously, without marking it as running forever", async () => {
      const s = setup();
      bridge.mockImplementationOnce(() => {
        throw new Error("not a promise");
      });
      const jobs = createJobs(s.ctx, s.services);
      jobs.start();
      await vi.advanceTimersByTimeAsync(5_000);
      expect(s.log.error).toHaveBeenCalledWith({ job: "bridge.notify", code: undefined, err: "not a promise" }, "job failed");
      await vi.advanceTimersByTimeAsync(5_000);
      expect(bridge).toHaveBeenCalledTimes(2);
      await jobs.stop();
    });

    it("logs runs that changed something at info, and quiet runs not at all", async () => {
      const s = setup({ grantsExpire: async () => 3 });
      const jobs = createJobs(s.ctx, s.services);
      jobs.start();
      await vi.advanceTimersByTimeAsync(30_000);
      expect(s.log.info).toHaveBeenCalledWith({ job: "grants.expire", changed: 3 }, "job changed state");
      expect(s.log.info).toHaveBeenCalledTimes(1);
      await jobs.stop();
    });

    it("starts once however often it is called", async () => {
      const s = setup();
      const jobs = createJobs(s.ctx, s.services);
      jobs.start();
      jobs.start();
      await vi.advanceTimersByTimeAsync(5_000);
      expect(bridge).toHaveBeenCalledTimes(1);
      await jobs.stop();
    });
  });

  describe("stop", () => {
    it("clears the timers and waits for runs in flight", async () => {
      const run = deferred<number>();
      const s = setup({ grantsExpire: () => run.promise });
      const jobs = createJobs(s.ctx, s.services);
      jobs.start();
      await vi.advanceTimersByTimeAsync(30_000);
      let stopped = false;
      const stopping = jobs.stop().then(() => {
        stopped = true;
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(stopped).toBe(false);
      run.resolve(0);
      await stopping;
      expect(stopped).toBe(true);

      const calls = bridge.mock.calls.length;
      await vi.advanceTimersByTimeAsync(120_000);
      expect(bridge.mock.calls.length).toBe(calls);
      expect(s.grantsExpire).toHaveBeenCalledTimes(1);
    });

    it("waits for a run in flight even when it fails", async () => {
      const run = deferred<number>();
      const s = setup({ approvalsExpire: () => run.promise });
      const jobs = createJobs(s.ctx, s.services);
      jobs.start();
      await vi.advanceTimersByTimeAsync(15_000);
      const stopping = jobs.stop();
      run.reject(new Error("late failure"));
      await expect(stopping).resolves.toBeUndefined();
      expect(s.log.error).toHaveBeenCalledWith(expect.objectContaining({ job: "approvals.expire", err: "late failure" }), "job failed");
    });

    it("cannot be restarted", async () => {
      const s = setup();
      const jobs = createJobs(s.ctx, s.services);
      await jobs.stop();
      jobs.start();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(bridge).not.toHaveBeenCalled();
      expect(s.grantsExpire).not.toHaveBeenCalled();
    });
  });

  describe("timers", () => {
    it("uses the timer functions it is given", async () => {
      const s = setup();
      const scheduled: Array<{ fn: () => void; ms: number; handle: object }> = [];
      const cleared: unknown[] = [];
      const jobs = createJobs(s.ctx, s.services, {
        setInterval: (fn, ms) => {
          const handle = { ms };
          scheduled.push({ fn, ms, handle });
          return handle;
        },
        clearInterval: (h) => cleared.push(h),
      });
      jobs.start();
      expect(scheduled.map((t) => t.ms).sort((a, b) => a - b)).toEqual([5_000, 15_000, 30_000, 30_000]);
      scheduled.find((t) => t.ms === 5_000)!.fn();
      await vi.advanceTimersByTimeAsync(0);
      expect(bridge).toHaveBeenCalledTimes(1);
      await jobs.stop();
      expect(cleared).toEqual(scheduled.map((t) => t.handle));
    });

    it("unrefs its default timers so they never keep the process alive", async () => {
      vi.useRealTimers();
      const unref = vi.fn();
      const handles: object[] = [];
      vi.spyOn(globalThis, "setInterval").mockImplementation((() => {
        const h = { unref };
        handles.push(h);
        return h;
      }) as unknown as typeof setInterval);
      const clear = vi.spyOn(globalThis, "clearInterval").mockImplementation(() => {});
      const s = setup();
      const jobs = createJobs(s.ctx, s.services);
      jobs.start();
      expect(handles).toHaveLength(4);
      expect(unref).toHaveBeenCalledTimes(4);
      await jobs.stop();
      expect(clear.mock.calls.map((c) => c[0])).toEqual(handles);
    });
  });
});
