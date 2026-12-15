#!/usr/bin/env node
// Adapted from pera-wallet@09cf7f73:apps/mcp-shim/src/index.ts
// Kept: the token comes from the environment, logs go to stderr (stdout is the MCP channel), and a
// missing token exits with code 2. Changed: PERA_TOKEN / PERA_API_URL, the proxy itself lives in ./proxy.
/**
 * pera-mcp: pera's MCP tools for clients that only start stdio servers. Every tools/list and tools/call
 * goes to `${PERA_API_URL}/mcp` with `Authorization: Bearer ${PERA_TOKEN}`; nothing is signed, decided
 * or stored here.
 *
 *   PERA_TOKEN=pat_… PERA_API_URL=https://api.pera.sh npx -y pera-mcp
 */
import { createRequire } from "node:module";
import { ConfigError, readConfig } from "./config.js";
import { startProxy, Upstream } from "./proxy.js";

const log = (message: string): void => {
  process.stderr.write(`[pera-mcp] ${message}\n`);
};

function main(): void {
  let config;
  try {
    config = readConfig(process.env);
  } catch (err) {
    log(err instanceof ConfigError ? err.message : String(err));
    process.exit(2);
  }
  const { version } = createRequire(import.meta.url)("../package.json") as { version: string };
  const upstream = new Upstream({ endpoint: config.endpoint, token: config.token, version });
  startProxy({ upstream, version, log });
  log(`pera-mcp ${version}: forwarding to ${config.endpoint.href}`);
  // The client closing stdin ends the session; close the connection to pera and leave.
  process.stdin.once("end", () => {
    void upstream.close().finally(() => process.exit(0));
  });
}

main();
