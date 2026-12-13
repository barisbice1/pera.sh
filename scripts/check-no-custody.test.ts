import { Keypair } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import { scan } from "./check-no-custody";

const run = (files: Record<string, string>) => scan(Object.keys(files), (f) => files[f]!);

describe("no-custody check", () => {
  it("flags secret-key creation in production code and allows it in tests and spikes", () => {
    const code = "const k = Keypair.random();";
    expect(run({ "apps/api/src/x.ts": code }).map((f) => f.rule)).toEqual(["keypair-secret"]);
    expect(run({ "packages/stellar/src/sign.test.ts": code })).toEqual([]);
    expect(run({ "scripts/spike-privy-signer.ts": code })).toEqual([]);
    expect(run({ "packages/privy/testing/fake.ts": code })).toEqual([]);
  });

  it("flags only checksum-valid secret seed literals", () => {
    const secret = Keypair.random().secret();
    expect(run({ "apps/api/src/x.ts": `const s = "${secret}";` }).map((f) => f.rule)).toEqual(["secret-literal"]);
    expect(run({ "apps/api/src/x.ts": `const s = "S${"A".repeat(55)}";` })).toEqual([]);
  });

  it("keeps the EVM gas key, the authorization key and JWT exchange in their places", () => {
    expect(run({ "packages/cctp/src/base.ts": "privateKeyToAccount(k)" }).map((f) => f.rule)).toEqual(["evm-private-key"]);
    expect(run({ "apps/relayer/src/index.ts": "privateKeyToAccount(k)" })).toEqual([]);
    expect(run({ "apps/api/src/env.ts": "PRIVY_AUTHORIZATION_KEY: z.string()" }).map((f) => f.rule)).toEqual(["authorization-key"]);
    expect(run({ "packages/privy/src/env.ts": "process.env.PRIVY_AUTHORIZATION_KEY" })).toEqual([]);
    expect(run({ "apps/api/src/x.ts": "authorization_context: { user_jwts: [t] }" }).map((f) => f.rule)).toEqual(["user-jwt-exchange"]);
  });

  it("rejects secret-looking columns in migrations but ignores SQL comments", () => {
    expect(run({ "packages/db/migrations/0001_init.sql": "create table w (agent_secret_enc text);" }).length).toBeGreaterThan(0);
    expect(run({ "packages/db/migrations/0001_init.sql": "-- no private keys here\ncreate table w (address text);" })).toEqual([]);
  });

  it("rejects other-chain wallet creation and secret env vars", () => {
    expect(run({ "apps/dashboard/src/main.tsx": "ethereum: { createOnLogin: 'all-users' }" }).map((f) => f.rule)).toEqual(["other-chain-wallets"]);
    expect(run({ "apps/api/src/env.ts": "SPONSOR_SECRET: z.string()" }).map((f) => f.rule)).toEqual(["secret-env"]);
  });
});
