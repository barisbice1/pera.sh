// How each assistant is connected: the same few lines in the dashboard, with a real token in them,
// and in the docs, with a placeholder. Every one of these takes a remote server over HTTP with a
// bearer header, so nothing has to be installed.
export type ClientId = "claude" | "codex" | "grok" | "hermes" | "cursor" | "other";

export interface Snippet {
  /** what to do with it */
  say: string;
  code: string;
  lang: "sh" | "toml" | "yaml" | "json" | "text";
}

export interface Client {
  id: ClientId;
  name: string;
  snippets: (url: string, token: string) => Snippet[];
}

export const CLIENTS: Client[] = [
  {
    id: "claude",
    name: "Claude Code",
    snippets: (url, token) => [{ say: "Run this in a terminal.", lang: "sh", code: `claude mcp add --transport http --scope user pera ${url} --header "Authorization: Bearer ${token}"` }],
  },
  {
    id: "codex",
    name: "Codex",
    snippets: (url, token) => [
      { say: "Add this to ~/.codex/config.toml.", lang: "toml", code: `[mcp_servers.pera]\nurl = "${url}"\nbearer_token_env_var = "PERA_TOKEN"` },
      { say: "Codex reads the token from its environment, so put this in your shell profile and open a new terminal.", lang: "sh", code: `export PERA_TOKEN=${token}` },
    ],
  },
  {
    id: "grok",
    name: "Grok Build",
    snippets: (url, token) => [{ say: "Run this in a terminal.", lang: "sh", code: `grok mcp add --transport http pera ${url} --header "Authorization: Bearer ${token}"` }],
  },
  {
    id: "hermes",
    name: "Hermes",
    snippets: (url, token) => [
      { say: "Add this to ~/.hermes/config.yaml.", lang: "yaml", code: `mcp_servers:\n  pera:\n    url: "${url}"\n    headers:\n      Authorization: "Bearer \${PERA_TOKEN}"\n    timeout: 300\n    connect_timeout: 30` },
      { say: "The token goes in ~/.hermes/.env.", lang: "sh", code: `PERA_TOKEN=${token}` },
    ],
  },
  {
    id: "cursor",
    name: "Cursor",
    snippets: (url, token) => [{ say: "Add this to ~/.cursor/mcp.json, then restart Cursor.", lang: "json", code: JSON.stringify({ mcpServers: { pera: { url, headers: { Authorization: `Bearer ${token}` } } } }, null, 2) }],
  },
  {
    id: "other",
    name: "Something else",
    snippets: (url, token) => [
      { say: "Any client that speaks MCP over Streamable HTTP needs this address.", lang: "text", code: url },
      { say: "And this header with every request.", lang: "text", code: `Authorization: Bearer ${token}` },
    ],
  },
];

export const clientOf = (id: ClientId) => CLIENTS.find((c) => c.id === id)!;
