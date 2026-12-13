import { defineConfig } from "vitest/config";

/** Offline suite: runs on every push. No network; live checks live in *.live.test.ts (vitest.live.config.ts). */
export default defineConfig({
  test: {
    include: ["packages/**/*.test.ts", "apps/**/*.test.ts", "tests/**/*.test.ts", "scripts/**/*.test.ts"],
    exclude: ["**/node_modules/**", "**/dist/**", "**/*.live.test.ts"],
    testTimeout: 20_000,
  },
});
