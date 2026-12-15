/**
 * Relayer process entry (plan 5.7): `pnpm --filter @pera/relayer start` (or `pnpm dev:relayer`).
 * Reads its own variables (the repo .env fills what the process environment leaves unset; the rest of
 * that file, the API's secrets included, is never read into this process), starts the loop, and stops
 * gracefully on SIGINT/SIGTERM: the row in progress finishes, then the database closes. A second
 * signal exits at once. An inherited RELAYER_EVM_PRIVATE_KEY is removed from process.env once read,
 * so nothing later in the process (a child process, a dump of the environment) can pick it up.
 */
import { errorMessage, logger } from "@pera/core";
import { startRelayer, type RunningRelayer } from "./app";
import { parseRelayerEnv, relayerEnvSource, type RelayerEnv } from "./env";

const log = logger.child({ name: "relayer" });

let env: RelayerEnv;
try {
  env = parseRelayerEnv(relayerEnvSource());
} catch (err) {
  // parseEnvWith names variables and rules only, never values.
  log.fatal({ err: errorMessage(err) }, "invalid relayer environment");
  process.exit(1);
} finally {
  delete process.env.RELAYER_EVM_PRIVATE_KEY;
}
logger.level = env.LOG_LEVEL;
log.level = env.LOG_LEVEL;

let running: RunningRelayer;
try {
  running = await startRelayer({ env, log });
} catch (err) {
  // e.g. db_unavailable: the message names the host only, never the URL.
  log.fatal({ err: errorMessage(err) }, "relayer could not start");
  process.exit(1);
}

let shuttingDown = false;
async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) {
    log.warn({ signal }, "second signal: exiting without waiting");
    process.exit(1);
  }
  shuttingDown = true;
  log.info({ signal }, "relayer shutting down");
  try {
    await running.close();
    process.exit(0);
  } catch (err) {
    log.error({ err: errorMessage(err) }, "relayer shutdown failed");
    process.exit(1);
  }
}

process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
