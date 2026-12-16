/**
 * Where the MCP smoke test connects and with which token. The rules match pera-mcp's own config
 * (apps/mcp/src/config.ts): plain http only for a loopback API, so the token never crosses a network
 * in clear text, and no credentials, query or fragment in the URL.
 */

/** The local API from `pnpm dev`. */
export const DEFAULT_API_URL = "http://localhost:3000";

export class ConfigError extends Error {}

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** `${apiUrl}/mcp` (a URL that already ends in /mcp is kept). */
export function mcpEndpoint(raw: string | undefined): URL {
  const text = raw?.trim() || DEFAULT_API_URL;
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw new ConfigError("PERA_API_URL must be an absolute URL such as https://api.pera.sh or http://localhost:3000.");
  }
  if (url.protocol !== "https:" && !(url.protocol === "http:" && LOOPBACK.has(url.hostname))) {
    throw new ConfigError("PERA_API_URL must use https (plain http only for localhost).");
  }
  if (url.username || url.password || url.search || url.hash) throw new ConfigError("PERA_API_URL must not carry credentials, a query or a fragment.");
  const path = url.pathname.replace(/\/+$/, "");
  url.pathname = path.endsWith("/mcp") ? path : `${path}/mcp`;
  return url;
}

/** PERA_TOKEN: an agent token from the dashboard. Messages never echo it. */
export function readToken(raw: string | undefined): string {
  const token = raw?.trim();
  if (!token) throw new ConfigError("PERA_TOKEN is required: create an agent token in the pera dashboard and pass it as PERA_TOKEN.");
  if (!/^pat_\S+$/.test(token)) throw new ConfigError("PERA_TOKEN must be a pera agent token (pat_…).");
  return token;
}

/** Removes every copy of the token from text that is about to be printed. */
export function redactor(token: string): (text: string) => string {
  return (text) => (token.length > 0 ? text.split(token).join("pat_[redacted]") : text);
}
