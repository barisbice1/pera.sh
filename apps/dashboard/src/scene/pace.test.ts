import { describe, expect, it } from "vitest";

import { Pace } from "./pace";

const TICK = 1000 / 60;

/** A machine that needs `full` ms for a whole frame, three quarters of it for the water, and shows a frame every `every` ms at best. */
function run(pace: Pace, seconds: number, full: number, every = TICK) {
  const grades = [pace.grade];
  for (let t = 0; t < seconds * 1000 && !pace.hopeless; ) {
    const work = full * (0.75 * pace.sea ** 2 + 0.25 * pace.other ** 2);
    const ms = Math.max(1, Math.ceil(work / every - 0.05)) * every;
    if (pace.asks) pace.worked(work);
    if (pace.frame(ms)) grades.push(pace.grade);
    t += ms;
  }
  return grades;
}

describe("how much a machine is asked to draw", () => {
  it("leaves a fast machine alone", () => {
    expect(run(new Pace(), 30, 5)).toEqual([0]);
  });

  it("takes nothing away when only the browser holds frames back", () => {
    expect(run(new Pace(), 30, 5, 1000 / 30)).toEqual([0]);
  });

  it("goes down until frames come on time, and settles there", () => {
    const pace = new Pace();
    run(pace, 10, 34);
    const settled = pace.grade;
    expect(settled).toBeGreaterThan(0);
    expect(run(pace, 60, 34)).toEqual([settled]);
    expect(pace.hopeless).toBe(false);
  });

  it.each([TICK, 1000 / 30])("comes back up once the machine is free again (a frame every %d ms)", (every) => {
    const pace = new Pace();
    run(pace, 10, 60, every);
    expect(pace.grade).toBeGreaterThan(1);
    run(pace, 60, 4, every);
    expect(pace.grade).toBe(0);
  });

  it("does not go up and down for ever", () => {
    // easy at the coarsest grade, too much at the finest
    const pace = new Pace();
    expect(run(pace, 300, 24).length).toBeLessThan(8);
  });

  it("gives up only where nothing helps", () => {
    const pace = new Pace();
    run(pace, 60, 2000);
    expect(pace.hopeless).toBe(true);
  });
});
