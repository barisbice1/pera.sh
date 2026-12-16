/**
 * pnpm dev:mock: the real pera API on the offline kit for dashboard work (plan 6.1), on 127.0.0.1.
 * Everything behind it is fake (Privy, the Stellar chain, x402, Circle); see docs/dev-mock.md.
 */
import { errorMessage, logger } from "@pera/core";
import { banner, parseCli, USAGE, writeTokensFile, type CliOptions } from "./lib/dev-mock/cli";
import { startDevMock } from "./lib/dev-mock/server";

async function main(): Promise<void> {
  let opts: CliOptions;
  try {
    opts = parseCli(process.argv.slice(2), process.env);
  } catch (e) {
    console.error(`${errorMessage(e)}\n\n${USAGE}`);
    process.exit(2);
  }
  if (opts.help) {
    console.log(USAGE);
    return;
  }

  const mock = await startDevMock({
    port: opts.port,
    dashboardOrigins: opts.dashboardOrigins,
    clock: opts.clock,
    log: logger.child({ name: "dev-mock" }, { level: process.env.LOG_LEVEL ?? "warn" }),
  });
  console.log(banner(mock));
  if (opts.writeTokens !== null) {
    const { ignored } = await writeTokensFile(opts.writeTokens, mock);
    console.log(`\nFake tokens written to ${opts.writeTokens}.`);
    if (ignored === false) console.log(`Note: git does not ignore ${opts.writeTokens}; a name like .env.mock is ignored.`);
  }

  let stopping = false;
  const stop = (): void => {
    // A second Ctrl-C does not wait for the clean shutdown.
    if (stopping) process.exit(1);
    stopping = true;
    mock.close().then(
      () => process.exit(0),
      (e: unknown) => {
        console.error(`dev mock: shutdown failed: ${errorMessage(e)}`);
        process.exit(1);
      },
    );
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}

main().catch((e: unknown) => {
  console.error(`dev mock: could not start: ${errorMessage(e)}`);
  process.exit(1);
});
