/**
 * pnpm openapi: writes docs/openapi.json, the dashboard contract (plan 6.1), from apps/api's route
 * schemas and examples captured on the offline kit. --check exits 1 when the file is out of date.
 */
import { errorMessage } from "@pera/core";
import { runOpenApiCli } from "./lib/openapi/generate";

runOpenApiCli(process.argv.slice(2)).then(
  // Explicit exit: keep-alive sockets of the capture's loopback fetches would hold the process a few seconds.
  (code) => process.exit(code),
  (e: unknown) => {
    console.error(`openapi: ${errorMessage(e)}`);
    process.exit(1);
  },
);
