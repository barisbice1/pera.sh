/**
 * The kit clock in the dev mock. The API and the FakeChain read time only from the test kit's
 * ManualClock, so this is the one place that moves it: "live" keeps it at the wall clock plus whatever
 * /__dev/clock added (countdowns on cards and grants run as in production, a ledger closes every 5 s);
 * "frozen" moves it only on /__dev/clock (tests).
 */
import type { ManualClock } from "@pera/api/testing";

export type ClockMode = "live" | "frozen";

/** The most one /__dev/clock call may add: 30 days, the longest grant. */
export const MAX_ADVANCE_MS = 30 * 24 * 60 * 60 * 1000;

export interface ClockControl {
  readonly mode: ClockMode;
  /** Time added through advance() so far, ms. */
  readonly offsetMs: number;
  /** Moves the kit clock forward now (never back). */
  advance(ms: number): void;
  stop(): void;
}

export interface ClockControlOptions {
  mode: ClockMode;
  /** How often live mode catches up with the wall clock. Default 250 ms. */
  tickMs?: number;
  /** After every move (the world keeps the fake x402 RPC's ledger in step). */
  onMove?: () => void;
  /** Wall clock, epoch ms (tests). */
  wallNow?: () => number;
}

export function controlClock(clock: ManualClock, opts: ClockControlOptions): ClockControl {
  const wallNow = opts.wallNow ?? Date.now;
  let offsetMs = 0;
  let timer: ReturnType<typeof setInterval> | undefined;

  const catchUp = (): void => {
    const target = wallNow() + offsetMs;
    // Forward only: expiries and ledgers never run backwards, and a kit clock that seeding pushed
    // ahead simply waits for the wall clock.
    if (target > clock.now()) {
      clock.set(target);
      opts.onMove?.();
    }
  };

  if (opts.mode === "live") {
    catchUp();
    timer = setInterval(catchUp, opts.tickMs ?? 250);
    timer.unref?.();
  }

  return {
    mode: opts.mode,
    get offsetMs() {
      return offsetMs;
    },
    advance(ms: number) {
      if (!Number.isSafeInteger(ms) || ms < 0 || ms > MAX_ADVANCE_MS) throw new Error(`clock: advance takes 0 to ${MAX_ADVANCE_MS} whole ms, got ${ms}`);
      offsetMs += ms;
      clock.advance(ms);
      opts.onMove?.();
    },
    stop() {
      if (timer !== undefined) clearInterval(timer);
      timer = undefined;
    },
  };
}
