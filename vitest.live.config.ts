import { defineConfig } from "vitest/config";

/** Live suite (Stellar testnet, Base Sepolia, Privy CI app): run by hand and nightly, never on push. */
export default defineConfig({
  test: {
    include: ["packages/**/*.live.test.ts", "apps/**/*.live.test.ts", "tests/**/*.live.test.ts"],
    exclude: ["**/node_modules/**", "**/dist/**"],
    testTimeout: 180_000,
    hookTimeout: 180_000,
    fileParallelism: false,
  },
});
