// Adapted from pera-wallet@09cf7f73:apps/api/src/mcp/hermes.ts
// Also the connectKit helper of apps/dashboard/src/app/api.ts. Taken: the Hermes config snippet with an
// environment reference and its timeouts, the env line, the Claude Code HTTP command and the stdio server
// entry. Changed: PERA_AGENT_TOKEN → PERA_TOKEN, @pera/mcp → MCP_NPM_PACKAGE pinned to MCP_NPM_VERSION,
// server name "pera", user scope, a stdio command, no tool include list, skill link or deep link (it carried
// the token), shell arguments quoted, and these texts are built only here (the dashboard shows what
// POST /v1/agent-tokens returns).

/**
 * Connection commands for an assistant (plan 5.8): Claude Code over Streamable HTTP or through the npm
 * stdio server, Hermes, any other MCP client, and the try prompt shown under them. The token goes only
 * in a header or an environment variable, never in a URL (MCP forbids tokens in query strings).
 */

/** npm package of the stdio MCP server (apps/mcp). Provisional: the name is confirmed on Day 1 (plan 5.8). */
export const MCP_NPM_PACKAGE = "pera-mcp";
/** Version the commands pin, so a later release never changes what a user already ran. */
export const MCP_NPM_VERSION = "0.1.0";
/** Server name in every client's configuration. */
export const MCP_SERVER_NAME = "pera";
export const HERMES_CONFIG_PATH = "~/.hermes/config.yaml";
export const HERMES_ENV_PATH = "~/.hermes/.env";
/** Hermes reads the token from its environment; the config file holds only this reference. */
const HERMES_TOKEN_REFERENCE = "${PERA_TOKEN}";
/** Seconds Hermes waits for one tool call (the hackathon's value): a submit may wait 90 s for the chain, approval_status long-polls 50 s. */
const HERMES_TIMEOUT_SECONDS = 300;
const HERMES_CONNECT_TIMEOUT_SECONDS = 30;

const AGENT_TOKEN_RE = /^pat_[A-Za-z0-9_-]+$/;
/** Characters no POSIX shell expands or splits on; the first one also excludes "=" and "~" expansion. */
const SHELL_PLAIN = /^[A-Za-z0-9_./-][A-Za-z0-9_@%+=:,./-]*$/;
/** Safe inside double quotes in POSIX shells, PowerShell and cmd alike (no $, `, \, ", ! or newline). */
const DOUBLE_QUOTE_SAFE = /^[^"$`\\!\r\n]*$/;

/**
 * One shell word for `arg`: as is when nothing in it is special, in double quotes when only spaces
 * and similar are (the form the plan shows, and the one Windows shells also read), otherwise in
 * single quotes with embedded quotes escaped, so a URL or token can never break out of its argument.
 */
export function shellQuote(arg: string): string {
  if (SHELL_PLAIN.test(arg)) return arg;
  if (DOUBLE_QUOTE_SAFE.test(arg)) return `"${arg}"`;
  return `'${arg.replace(/'/g, `'\\''`)}'`;
}

const shellCommand = (words: string[]): string => words.map(shellQuote).join(" ");

/** A YAML double-quoted scalar: JSON string syntax is valid YAML, with every special character escaped. */
const yamlString = (s: string): string => JSON.stringify(s);

export interface ConnectionCommands {
  /** The Streamable HTTP endpoint. */
  mcpUrl: string;
  claudeCode: {
    /** claude mcp add --transport http … --header "Authorization: Bearer pat_…" */
    http: string;
    /** claude mcp add --transport stdio --env PERA_TOKEN=… --env PERA_API_URL=… … -- npx -y <package>@<version> */
    stdio: string;
  };
  hermes: {
    configPath: string;
    /** mcp_servers.pera for config.yaml; the token appears only as an environment reference. */
    config: string;
    envPath: string;
    /** PERA_TOKEN=pat_… for Hermes' .env file. */
    env: string;
  };
  /** For any other MCP client. */
  generic: {
    http: { url: string; headers: { Authorization: string } };
    stdio: { command: string; args: string[]; env: { PERA_TOKEN: string; PERA_API_URL: string } };
  };
}

function apiBase(publicApiUrl: string): string {
  let url: URL;
  try {
    url = new URL(publicApiUrl);
  } catch {
    throw new TypeError("connectionCommands: publicApiUrl is not a URL");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new TypeError("connectionCommands: publicApiUrl must be http(s)");
  if (url.search || url.hash || url.username || url.password) throw new TypeError("connectionCommands: publicApiUrl must be a plain base URL");
  return publicApiUrl.replace(/\/+$/, "");
}

/** Every way to connect an assistant with this pat_ token to the API at publicApiUrl (env PUBLIC_API_URL). */
export function connectionCommands(p: { publicApiUrl: string; token: string }): ConnectionCommands {
  // Both come from pera (env and the token minter), never from a request; a bad one is a programming error.
  if (!AGENT_TOKEN_RE.test(p.token)) throw new TypeError("connectionCommands: expected a pat_ agent token");
  const api = apiBase(p.publicApiUrl);
  const mcpUrl = `${api}/mcp`;
  const authorization = `Bearer ${p.token}`;
  const npmSpec = `${MCP_NPM_PACKAGE}@${MCP_NPM_VERSION}`;

  const config = [
    "mcp_servers:",
    `  ${MCP_SERVER_NAME}:`,
    `    url: ${yamlString(mcpUrl)}`,
    "    headers:",
    `      Authorization: ${yamlString(`Bearer ${HERMES_TOKEN_REFERENCE}`)}`,
    `    timeout: ${HERMES_TIMEOUT_SECONDS}`,
    `    connect_timeout: ${HERMES_CONNECT_TIMEOUT_SECONDS}`,
    "",
  ].join("\n");

  return {
    mcpUrl,
    claudeCode: {
      http: shellCommand(["claude", "mcp", "add", "--transport", "http", "--scope", "user", MCP_SERVER_NAME, mcpUrl, "--header", `Authorization: ${authorization}`]),
      // --scope sits between the variadic --env flags and the server name, so the name is never read as one more env pair.
      stdio: shellCommand([
        "claude",
        "mcp",
        "add",
        "--transport",
        "stdio",
        "--env",
        `PERA_TOKEN=${p.token}`,
        "--env",
        `PERA_API_URL=${api}`,
        "--scope",
        "user",
        MCP_SERVER_NAME,
        "--",
        "npx",
        "-y",
        npmSpec,
      ]),
    },
    hermes: { configPath: HERMES_CONFIG_PATH, config, envPath: HERMES_ENV_PATH, env: `PERA_TOKEN=${p.token}` },
    generic: {
      http: { url: mcpUrl, headers: { Authorization: authorization } },
      stdio: { command: "npx", args: ["-y", npmSpec], env: { PERA_TOKEN: p.token, PERA_API_URL: api } },
    },
  };
}

/** The first thing to ask a newly connected assistant: pay pera's demo resource (plan 5.8). null without DEMO_RESOURCE_URL. */
export function tryPrompt(demoResourceUrl: string | undefined): string | null {
  return demoResourceUrl ? `Pay this URL: ${demoResourceUrl}` : null;
}
