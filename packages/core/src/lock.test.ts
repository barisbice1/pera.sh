import { describe, expect, it } from "vitest";
import { lockedKeyCount, withKeyLock } from "./lock";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("withKeyLock", () => {
  it("serialises work on the same key and keeps order", async () => {
    const log: string[] = [];
    const job = (name: string, ms: number) =>
      withKeyLock("acct", async () => {
        log.push(`start ${name}`);
        await sleep(ms);
        log.push(`end ${name}`);
        return name;
      });
    const results = await Promise.all([job("a", 20), job("b", 1), job("c", 5)]);
    expect(results).toEqual(["a", "b", "c"]);
    expect(log).toEqual(["start a", "end a", "start b", "end b", "start c", "end c"]);
  });

  it("runs different keys concurrently", async () => {
    let running = 0;
    let peak = 0;
    const job = (key: string) =>
      withKeyLock(key, async () => {
        running++;
        peak = Math.max(peak, running);
        await sleep(10);
        running--;
      });
    await Promise.all([job("x"), job("y"), job("z")]);
    expect(peak).toBe(3);
  });

  it("releases the lock when the work throws and forgets drained keys", async () => {
    await expect(withKeyLock("boom", async () => Promise.reject(new Error("fail")))).rejects.toThrow("fail");
    await expect(withKeyLock("boom", async () => "after")).resolves.toBe("after");
    expect(lockedKeyCount()).toBe(0);
  });
});
