/**
 * pera-mcp settings from the environment. PERA_TOKEN is the owner's agent token (pat_…) from the pera
 * dashboard; PERA_API_URL is the pera API. Nothing else is read, and nothing is stored.
 */

/** The public demo API. Placeholder until the production domain is fixed: set PERA_API_URL to override. */
export const DEFAULT_API_URL = "https://api.pera.sh";

export interface ProxyConfig {
  /** The remote MCP endpoint: `${PERA_API_URL}/mcp`. */
  endpoint: URL;
  token: string;
}

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * Reads PERA_TOKEN (required, pat_…) and PERA_API_URL (default DEFAULT_API_URL). Plain http is accepted
 * for a loopback API only, so the token never crosses a network in clear text. Error messages never
 * echo the token.
 */
export function readConfig(env: Record<string, string | undefined>): ProxyConfig {
  const token = env.PERA_TOKEN?.trim();
  if (!token) throw new ConfigError("PERA_TOKEN is required: create an agent token in the pera dashboard and pass it as PERA_TOKEN.");
  if (!/^pat_\S+$/.test(token)) throw new ConfigError("PERA_TOKEN must be a pera agent token (pat_…).");

  const raw = env.PERA_API_URL?.trim() || DEFAULT_API_URL;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new ConfigError("PERA_API_URL must be an absolute URL such as https://api.pera.sh.");
  }
  if (url.protocol !== "https:" && !(url.protocol === "http:" && LOOPBACK.has(url.hostname))) {
    throw new ConfigError("PERA_API_URL must use https (plain http only for localhost).");
  }
  if (url.username || url.password || url.search || url.hash) throw new ConfigError("PERA_API_URL must not carry credentials, a query or a fragment.");

  const path = url.pathname.replace(/\/+$/, "");
  url.pathname = path.endsWith("/mcp") ? path : `${path}/mcp`;
  return { endpoint: url, token };
}
