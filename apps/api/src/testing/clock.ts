import type { Clock } from "../context";

/** The kit's default "now": 2026-12-14T12:00:00Z. Fixed so ledgers, expiries and ISO strings are stable across runs. */
export const TEST_NOW = Date.parse("2026-12-14T12:00:00Z");

function assertMs(ms: number, what: string): void {
  if (!Number.isFinite(ms) || !Number.isInteger(ms)) throw new Error(`ManualClock: ${what} must be a whole number of milliseconds, got ${ms}`);
}

/**
 * A clock that only moves when the test moves it. The API reads time only through ctx.clock, and the
 * FakeChain derives its ledger and close time from the same clock, so one advance() moves both.
 */
export class ManualClock implements Clock {
  private ms: number;

  constructor(startMs: number = TEST_NOW) {
    assertMs(startMs, "the start time");
    this.ms = startMs;
  }

  now(): number {
    return this.ms;
  }

  /** Jumps to an absolute epoch-ms time (backwards too). */
  set(ms: number): void {
    assertMs(ms, "the time");
    this.ms = ms;
  }

  /** Moves forward by `ms`; use set() to go back, so a sign slip cannot rewind the clock unnoticed. */
  advance(ms: number): void {
    assertMs(ms, "the step");
    if (ms < 0) throw new Error(`ManualClock: advance() takes a non-negative step, got ${ms}; use set() to go back`);
    this.ms += ms;
  }
}
