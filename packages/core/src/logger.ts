// Adapted from pera-wallet@09cf7f73:packages/core/src/logger.ts
import pino from "pino";

/**
 * Never logged: bearer tokens (Privy identity tokens, pat_ agent tokens), pera's authorization key
 * and any JWT handed to Privy. Paths follow pino/fast-redact syntax.
 */
export const REDACT_PATHS = [
  "req.headers.authorization",
  "req.headers.cookie",
  "headers.authorization",
  "authorization",
  "*.authorization",
  "*.authorization_private_keys",
  "*.authorization_context",
  "*.user_jwts",
  "*.privateKey",
  "*.secret",
  "*.token",
];

export const logger = pino({
  level: process.env.LOG_LEVEL ?? "info",
  base: undefined,
  timestamp: pino.stdTimeFunctions.isoTime,
  redact: { paths: REDACT_PATHS, censor: "[redacted]" },
});

export const childLogger = (name: string) => logger.child({ name });
export type Logger = typeof logger;
