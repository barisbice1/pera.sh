/**
 * The pnpm dev:mock command line: options from argv and the environment, the start banner and the
 * optional tokens file. The tokens are the kit's own fakes (FakePrivyGateway identity tokens and pat_
 * tokens of the mock's in-memory database): they work only against the running mock.
 */
import { spawnSync } from "node:child_process";
import { chmod, writeFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { TEST_DEMO_CONTRACT_ID } from "@pera/api/testing";
import type { ClockMode } from "./clock";
import { SEED_PAY_URL } from "./seed";
import { DEFAULT_DEV_MOCK_PORT, type DevMock } from "./server";
import { DEFAULT_DASHBOARD_ORIGIN } from "./world";

export interface CliOptions {
  port: number;
  dashboardOrigins: string[];
  clock: ClockMode;
  /** --write-tokens <file>; null: write nothing. */
  writeTokens: string | null;
  help: boolean;
}

export const USAGE = `Usage: pnpm dev:mock [--write-tokens <file>] [--frozen]

Runs the real pera API offline (fake Privy, fake Stellar testnet, fake x402 and Circle) on
127.0.0.1, seeded with one owner, two agent tokens and two cards waiting for approval.

  --write-tokens <file>  also write the fake tokens to <file> (dotenv lines; use a gitignored
                         name such as .env.mock)
  --frozen               the kit clock moves only on POST /__dev/clock (default: wall clock)

Environment: PORT (default ${DEFAULT_DEV_MOCK_PORT}), DASHBOARD_ORIGINS (comma-separated, default
${DEFAULT_DASHBOARD_ORIGIN}), LOG_LEVEL (default warn; info shows every request).`;

export function parseCli(argv: readonly string[], env: Record<string, string | undefined>): CliOptions {
  const { values } = parseArgs({
    args: [...argv],
    options: {
      "write-tokens": { type: "string" },
      frozen: { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
    strict: true,
    allowPositionals: false,
  });
  const rawPort = env.PORT?.trim();
  const port = rawPort ? Number(rawPort) : DEFAULT_DEV_MOCK_PORT;
  if (!Number.isInteger(port) || port < 0 || port > 65_535) throw new Error(`PORT must be a port number (0-65535), got "${rawPort}"`);
  const origins = (env.DASHBOARD_ORIGINS ?? "")
    .split(",")
    .map((o) => o.trim())
    .filter(Boolean);
  const writeTokens = values["write-tokens"];
  if (writeTokens !== undefined && writeTokens.trim() === "") throw new Error("--write-tokens needs a file name");
  return {
    port,
    dashboardOrigins: origins.length > 0 ? origins : [DEFAULT_DASHBOARD_ORIGIN],
    clock: values.frozen ? "frozen" : "live",
    writeTokens: writeTokens ?? null,
    help: values.help,
  };
}

const isoSeconds = (ms: number): string => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");

export function banner(mock: DevMock): string {
  const { seeded, url, world } = mock;
  const [first, second] = seeded.agents;
  const origins = world.tc.ctx.env.DASHBOARD_ORIGINS.join(", ");
  const clock =
    mock.clock.mode === "live" ? "live: follows the wall clock; POST /__dev/clock moves it ahead" : "frozen: only POST /__dev/clock moves it";
  return [
    "pera dev mock: the real pera API on fake Privy, a fake Stellar testnet, fake x402 and fake Circle.",
    "Offline: nothing leaves this machine. State lives in memory; Ctrl-C ends it.",
    "",
    `  API        ${url}   (REST /v1, /mcp, /__dev)`,
    `  Dashboard  ${origins}   (allowed by CORS and the /mcp Origin check)`,
    `  Clock      ${clock}; now ${isoSeconds(world.tc.clock.now())}`,
    "",
    `Owner ${seeded.owner.address}`,
    "  fake Privy wallet, funded by the fake Friendbot, USDC trustline, 20 USDC",
    "  Identity token (FAKE kit token, valid only against this mock) for the dashboard's Authorization: Bearer header:",
    `    ${seeded.owner.identityToken}`,
    "",
    `Agent token "${first!.name}" (FAKE pat_ token, valid only against this mock) for MCP clients:`,
    `    ${first!.token}`,
    `  claude mcp add --transport http pera-mock ${url}/mcp --header "Authorization: Bearer ${first!.token}"`,
    ...(second ? [`  A second token, "${second.name}", is listed by GET /__dev/state.`] : []),
    "",
    "Seeded: the default policy, a bridge destination, and in the history a write the owner approved and",
    "a write and a pay the policy denied. Waiting for the owner:",
    `  pay card     ${seeded.cards.pay}   0.01 USDC for ${SEED_PAY_URL}`,
    `  bridge card  ${seeded.cards.bridge}   1 USDC to Base Sepolia (two steps: approve, then burn)`,
    "",
    "What Privy does in the browser, and what happens outside pera:",
    `  POST /__dev/sign        {"hashHex":"<64 hex>"}       the owner's signature (signRawHash)`,
    `  POST /__dev/signers     {"action":"add"|"remove"}    addSigners / removeSigners with pera's key quorum`,
    `  POST /__dev/agent-call  {"tool":"write","arguments":{"contract_id":"${TEST_DEMO_CONTRACT_ID}","function":"ping","args":{"note":"hi"},"reason":"test"}}`,
    `                          an assistant's tool call; a new card arrives over SSE`,
    `  POST /__dev/clock       {"advanceMs":60000}         time passes; jobs and the fake relayer run`,
    "  GET  /__dev/state                                    tokens, ids, clock and cards",
    "See docs/dev-mock.md.",
  ].join("\n");
}

/** dotenv lines; PERA_TOKEN and PERA_API_URL are what pera-mcp (apps/mcp) reads. */
export function tokensFile(mock: DevMock): string {
  const { seeded, url } = mock;
  const lines = [
    `# pera dev mock (${url}): FAKE tokens, valid only against that mock process while it runs.`,
    `PERA_API_URL=${url}`,
    `PERA_DEV_IDENTITY_TOKEN=${seeded.owner.identityToken}`,
    `PERA_DEV_OWNER_ADDRESS=${seeded.owner.address}`,
    `PERA_TOKEN=${seeded.agents[0]!.token}`,
    ...seeded.agents.flatMap((a, i) => [`# agent token "${a.name}"`, `PERA_DEV_AGENT_TOKEN_${i + 1}=${a.token}`]),
  ];
  return `${lines.join("\n")}\n`;
}

/** Writes the tokens (mode 600). ignored: whether git ignores the file (null outside a git work tree). */
export async function writeTokensFile(path: string, mock: DevMock): Promise<{ ignored: boolean | null }> {
  await writeFile(path, tokensFile(mock), { mode: 0o600 });
  await chmod(path, 0o600);
  const check = spawnSync("git", ["check-ignore", "-q", "--", path], { stdio: "ignore" });
  return { ignored: check.status === 0 ? true : check.status === 1 ? false : null };
}
