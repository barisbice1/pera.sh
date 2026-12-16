// Adapted from pera-wallet@09cf7f73:packages/core/src/logger.ts
import pino from "pino";

/** Fields whose value is never logged, at the top level and up to two levels down. */
const SECRET_FIELDS = ["authorization_private_keys", "authorization_context", "user_jwts", "privateKey", "secret", "token"];

/**
 * Never logged: bearer tokens (Privy identity tokens, pat_ agent tokens), pera's authorization key
 * and any JWT handed to Privy. Paths follow pino/fast-redact syntax, where `*` stands for exactly one
 * key: `token` covers only the top level, so each field gets `token`, `*.token` and `*.*.token`.
 * A field nested deeper than that is not covered.
 */
export const REDACT_PATHS = [
  "req.headers.authorization",
  "req.headers.cookie",
  "headers.authorization",
  "authorization",
  "*.authorization",
  ...SECRET_FIELDS.flatMap((field) => [field, `*.${field}`, `*.*.${field}`]),
];

export const logger = pino({
  level: process.env.LOG_LEVEL ?? "info",
  base: undefined,
  timestamp: pino.stdTimeFunctions.isoTime,
  redact: { paths: REDACT_PATHS, censor: "[redacted]" },
});

export const childLogger = (name: string) => logger.child({ name });
export type Logger = typeof logger;
