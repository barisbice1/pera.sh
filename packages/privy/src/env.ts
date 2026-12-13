// Adapted from pera-wallet@09cf7f73:packages/evm/src/privy.ts
// Kept: the "is Privy configured" check and a lazily created shared client. Dropped: app-controlled
// EVM wallets, EVM signing, gas sponsorship and the reach into the SDK's private API client.
import { z } from "zod";
import { PeraError, optionalEnv, parseEnvWith } from "@pera/core";
import { createPrivyGateway, type PrivyGatewayOptions } from "./gateway";
import type { PrivyGateway } from "./types";

type Env = Record<string, string | undefined>;

const REQUIRED = ["PRIVY_APP_ID", "PRIVY_APP_SECRET", "PRIVY_AUTHORIZATION_KEY", "PRIVY_SIGNER_ID"] as const;

const PrivyEnvSchema = z.object({
  PRIVY_APP_ID: z.string().trim().min(1),
  PRIVY_APP_SECRET: z.string().trim().min(1),
  PRIVY_AUTHORIZATION_KEY: z.string().trim().min(1),
  PRIVY_SIGNER_ID: z.string().trim().min(1),
  PRIVY_JWT_VERIFICATION_KEY: optionalEnv(z.string().trim().min(1)),
});

export function isPrivyConfigured(env: Env = process.env): boolean {
  return REQUIRED.every((name) => (env[name] ?? "").trim().length > 0);
}

/**
 * Builds the gateway from PRIVY_* variables. This is the only place PRIVY_AUTHORIZATION_KEY is read
 * (plan 5.10), so apps never hold the key themselves. Errors name variables, never values.
 */
export function createPrivyGatewayFromEnv(env: Env = process.env, options: PrivyGatewayOptions = {}): PrivyGateway {
  const e = parseEnvWith(PrivyEnvSchema, env);
  return createPrivyGateway(
    {
      appId: e.PRIVY_APP_ID,
      appSecret: e.PRIVY_APP_SECRET,
      authorizationKey: e.PRIVY_AUTHORIZATION_KEY,
      signerId: e.PRIVY_SIGNER_ID,
      jwtVerificationKey: e.PRIVY_JWT_VERIFICATION_KEY,
    },
    options,
  );
}

let shared: PrivyGateway | undefined;

/** Process-wide gateway built from process.env on first use. */
export function getPrivyGateway(): PrivyGateway {
  if (!isPrivyConfigured()) {
    throw new PeraError("invalid_env", `Privy is not configured: set ${REQUIRED.join(", ")}`, { details: { variables: [...REQUIRED] } });
  }
  shared ??= createPrivyGatewayFromEnv();
  return shared;
}
