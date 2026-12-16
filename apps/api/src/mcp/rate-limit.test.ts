import { describe, expect, it } from "vitest";
import { ManualClock } from "../testing";
import { countToolCalls, createMcpRateLimiter, type McpAdmission } from "./rate-limit";

function admitted(a: McpAdmission): Extract<McpAdmission, { ok: true }> {
  if (!a.ok) throw new Error(`expected admission, got ${a.reason}: ${a.message}`);
  return a;
}

type Refusal = Extract<McpAdmission, { ok: false }>;

/** A refusal the caller may retry (calls_per_window or concurrency). */
function refused(a: McpAdmission): Exclude<Refusal, { reason: "batch_too_large" }> {
  if (a.ok) throw new Error("expected a refusal");
  if (a.reason === "batch_too_large") throw new Error(`expected a retryable refusal, got batch_too_large: ${a.message}`);
  return a;
}

function tooLarge(a: McpAdmission): Extract<Refusal, { reason: "batch_too_large" }> {
  if (a.ok || a.reason !== "batch_too_large") throw new Error(`expected batch_too_large, got ${a.ok ? "an admission" : a.reason}`);
  return a;
}

describe("createMcpRateLimiter", () => {
  it("admits 30 tool calls in a rolling minute and refuses the 31st with the seconds until a slot frees", () => {
    const clock = new ManualClock();
    const limiter = createMcpRateLimiter({ clock });
    for (let i = 0; i < 30; i++) {
      admitted(limiter.admit("tok", 1)).release();
      clock.advance(1_000);
    }
    // The first call was 30 s ago: it leaves the window in another 30 s.
    const no = refused(limiter.admit("tok", 1));
    expect(no.reason).toBe("calls_per_window");
    expect(no.retryAfterSeconds).toBe(30);
    expect(no.message).toMatch(/at most 30 tool calls per 60 s/);
    expect(limiter.usage("tok").calls).toBe(30);

    clock.advance(29_999);
    expect(refused(limiter.admit("tok", 1)).retryAfterSeconds).toBe(1);
    clock.advance(1);
    admitted(limiter.admit("tok", 1)).release();
    expect(limiter.usage("tok").calls).toBe(30);
  });

  it("counts nothing for a refused request", () => {
    const clock = new ManualClock();
    const limiter = createMcpRateLimiter({ clock, callsPerWindow: 2 });
    admitted(limiter.admit("tok", 2)).release();
    refused(limiter.admit("tok", 1));
    refused(limiter.admit("tok", 1));
    expect(limiter.usage("tok").calls).toBe(2);
    clock.advance(60_000);
    expect(limiter.usage("tok").calls).toBe(0);
    admitted(limiter.admit("tok", 2)).release();
  });

  it("lets requests without tool calls through at the call limit, but they hold a concurrency slot", () => {
    const clock = new ManualClock();
    const limiter = createMcpRateLimiter({ clock, callsPerWindow: 1 });
    admitted(limiter.admit("tok", 1)).release();
    refused(limiter.admit("tok", 1));
    const list = admitted(limiter.admit("tok", 0));
    expect(limiter.usage("tok")).toEqual({ calls: 1, inFlight: 1 });
    list.release();
    expect(limiter.usage("tok").inFlight).toBe(0);
  });

  it("allows 5 requests in flight per token and refuses the 6th until one is released", () => {
    const clock = new ManualClock();
    const limiter = createMcpRateLimiter({ clock });
    const held = Array.from({ length: 5 }, () => admitted(limiter.admit("tok", 1)));
    const no = refused(limiter.admit("tok", 0));
    expect(no.reason).toBe("concurrency");
    expect(no.retryAfterSeconds).toBe(1);
    // Another token is not affected.
    admitted(limiter.admit("other", 1)).release();

    held[0]!.release();
    held[0]!.release(); // idempotent: a second release frees nothing more
    expect(limiter.usage("tok").inFlight).toBe(4);
    const sixth = admitted(limiter.admit("tok", 1));
    refused(limiter.admit("tok", 1));
    for (const h of [...held.slice(1), sixth]) h.release();
    expect(limiter.usage("tok").inFlight).toBe(0);
  });

  it("does not count a request refused for concurrency in the call window", () => {
    const clock = new ManualClock();
    const limiter = createMcpRateLimiter({ clock, maxConcurrent: 2 });
    const one = admitted(limiter.admit("tok", 1));
    expect(refused(limiter.admit("tok", 2)).reason).toBe("concurrency");
    expect(limiter.usage("tok").calls).toBe(1);
    one.release();
  });

  it("counts every tools/call of a batch and computes when the whole batch fits", () => {
    const clock = new ManualClock();
    const limiter = createMcpRateLimiter({ clock, callsPerWindow: 5 });
    admitted(limiter.admit("tok", 3)).release();
    clock.advance(10_000);
    admitted(limiter.admit("tok", 1)).release();
    clock.advance(10_000);
    // 4 counted; a batch of 3 needs two of them gone: the second of the first three leaves at t = 60 s.
    const no = refused(limiter.admit("tok", 3));
    expect(no.retryAfterSeconds).toBe(40);
    // More than may ever run at once: refused for good, not "retry later".
    const tooBig = tooLarge(limiter.admit("tok", 6));
    expect(tooBig.maxToolCalls).toBe(5);
    expect(tooBig.message).toMatch(/at most 5 tool calls/);
  });

  it("holds one concurrency slot per tools/call, so a batch is in flight as many times as it carries calls", () => {
    const clock = new ManualClock();
    const limiter = createMcpRateLimiter({ clock });
    const three = admitted(limiter.admit("tok", 3));
    expect(limiter.usage("tok")).toEqual({ calls: 3, inFlight: 3 });
    // 3 + 3 > 5: refused whole, and nothing of it is counted.
    const no = refused(limiter.admit("tok", 3));
    expect(no.reason).toBe("concurrency");
    expect(no.retryAfterSeconds).toBe(1);
    expect(no.message).toMatch(/at most 5 tool calls in flight/);
    expect(limiter.usage("tok")).toEqual({ calls: 3, inFlight: 3 });
    const two = admitted(limiter.admit("tok", 2));
    // A request without tool calls (tools/list) still needs a slot.
    expect(refused(limiter.admit("tok", 0)).reason).toBe("concurrency");
    three.release();
    three.release(); // idempotent: frees its three slots once
    expect(limiter.usage("tok").inFlight).toBe(2);
    const again = admitted(limiter.admit("tok", 3));
    expect(limiter.usage("tok").inFlight).toBe(5);
    again.release();
    two.release();
    expect(limiter.usage("tok")).toEqual({ calls: 8, inFlight: 0 });
  });

  it("refuses a request carrying more tool calls than may run at once as batch_too_large, counting nothing", () => {
    const clock = new ManualClock();
    const limiter = createMcpRateLimiter({ clock });
    const no = tooLarge(limiter.admit("tok", 6));
    expect(no).toEqual({ ok: false, reason: "batch_too_large", maxToolCalls: 5, message: expect.stringMatching(/^One request may carry at most 5 tool calls/) });
    expect(limiter.usage("tok")).toEqual({ calls: 0, inFlight: 0 });
    admitted(limiter.admit("tok", 5)).release();
    // A smaller window lowers the bound too: such a request could never fit.
    expect(tooLarge(createMcpRateLimiter({ clock, callsPerWindow: 2 }).admit("tok", 3)).maxToolCalls).toBe(2);
  });

  it("forgets tokens whose window emptied", () => {
    const clock = new ManualClock();
    const limiter = createMcpRateLimiter({ clock });
    admitted(limiter.admit("tok", 1)).release();
    clock.advance(60_000);
    expect(limiter.usage("tok")).toEqual({ calls: 0, inFlight: 0 });
  });
});

describe("countToolCalls", () => {
  it("counts tools/call requests in a single message or a batch", () => {
    expect(countToolCalls({ jsonrpc: "2.0", id: 1, method: "tools/call", params: {} })).toBe(1);
    expect(countToolCalls({ jsonrpc: "2.0", id: 1, method: "tools/list" })).toBe(0);
    expect(
      countToolCalls([
        { jsonrpc: "2.0", id: 1, method: "tools/call" },
        { jsonrpc: "2.0", method: "notifications/initialized" },
        { jsonrpc: "2.0", id: 2, method: "tools/call" },
      ]),
    ).toBe(2);
  });

  it("is 0 for anything that is not a JSON-RPC request", () => {
    for (const body of [undefined, null, "tools/call", 7, [], [null, "x"], { method: 1 }]) expect(countToolCalls(body)).toBe(0);
  });
});
