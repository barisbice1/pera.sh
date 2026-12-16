# pera-mcp

pera's MCP tools for assistants that start local (stdio) MCP servers.

pera is an ask-first agent wallet on the **Stellar testnet** (no real funds). The owner's key stays with the owner. Every `sign`, `write`, `swap`, `bridge` and `pay` call goes through the owner's policy, which answers ask, allow or deny; allow exists only inside a time-limited grant the owner signed.

pera-mcp holds no keys and decides nothing. It forwards `tools/list` and `tools/call` to pera's `/mcp` endpoint (Streamable HTTP) with your agent token in the `Authorization` header, and hands pera's answers back unchanged.

## Before you start

- An agent token (`pat_…`) from the pera dashboard. The dashboard shows the commands below with your token and API address filled in.
- Node.js 20 or later, for the stdio server.

In the commands, `<api>` is the pera API address, for example `https://api.pera.sh`.

## Claude Code

Claude Code speaks Streamable HTTP, so it can connect to pera directly, without this package:

```sh
claude mcp add --transport http --scope user pera https://<api>/mcp --header "Authorization: Bearer pat_…"
```

Through this package (stdio):

```sh
claude mcp add --transport stdio --env PERA_TOKEN=pat_… --env PERA_API_URL=https://<api> --scope user pera -- npx -y pera-mcp@0.1.0
```

## Hermes

Hermes also connects over HTTP. In `~/.hermes/config.yaml`:

```yaml
mcp_servers:
  pera:
    url: "https://<api>/mcp"
    headers:
      Authorization: "Bearer ${PERA_TOKEN}"
    timeout: 300
    connect_timeout: 30
```

The config holds only a reference; the token goes in `~/.hermes/.env`:

```sh
PERA_TOKEN=pat_…
```

## Other MCP clients

Over HTTP: `https://<api>/mcp` with the header `Authorization: Bearer pat_…`. Through stdio:

```json
{
  "mcpServers": {
    "pera": {
      "command": "npx",
      "args": ["-y", "pera-mcp@0.1.0"],
      "env": { "PERA_TOKEN": "pat_…", "PERA_API_URL": "https://<api>" }
    }
  }
}
```

## Configuration

| Variable | Required | Meaning |
|---|---|---|
| `PERA_TOKEN` | yes | Your agent token (`pat_…`). Sent only in the `Authorization` header: never in a URL, never in a log. |
| `PERA_API_URL` | no | The pera API. Default `https://api.pera.sh`, the public demo API (a placeholder until the production address is fixed). `/mcp` is added to it. Must be https, except on localhost. |

Without `PERA_TOKEN`, or with a malformed setting, pera-mcp exits with code 2 and says why on stderr.

## Tools

pera-mcp lists whatever pera lists, with pera's schemas and annotations:

- `sign`, `write`, `swap`, `bridge`, `pay`: each call goes through the owner's policy. `pending_approval` means the owner decides in the dashboard; `denied` is final for that request; `unknown` means it may have gone through.
- `approval_status`: where an approval or operation stands; it can wait up to 50 seconds for the owner.
- `wallet`: address, balances, the policy, and whether this token can run tools without asking.

pera's own instructions to the assistant come with the server. If pera cannot be reached at start, pera-mcp uses a short built-in version.

## When something fails

pera-mcp sends a call a second time only if the call just reads or surely never reached pera:

- `approval_status`, `wallet` and `tools/list` are sent once more after a network error, a timeout or a 5xx answer.
- Any call is sent once more when its first attempt never left pera-mcp (the connection could not be opened, or had closed).
- For `sign`, `write`, `swap`, `bridge` and `pay`, a call that was sent but got no answer comes back as `outcome_unknown`: it may have run. Check `approval_status` with the ids you have, or repeat the call with the same `client_request_id`; pera then returns the first outcome instead of running it again.
- One connection serves all calls; a failed call does not interrupt the others.
- Each request to pera waits at most 120 seconds.

pera's own answers, `denied` and `failed` included, pass through as they are. Errors from pera-mcp itself are tool results with `isError: true` and a body `{"error": {"code": "…", "message": "…"}}`:

| Code | Meaning |
|---|---|
| `token_invalid` | pera refused `PERA_TOKEN` (missing, unknown, revoked or expired). Nothing ran. |
| `rate_limited` | Over pera's per-token limit: 30 tool calls a minute, 5 tool calls at a time (each call in a batch counts). Nothing ran. |
| `request_refused` | Another 4xx answer from pera or a proxy in front of it, such as a wrong `PERA_API_URL`. Nothing ran. |
| `connect_refused` | pera refused the MCP handshake. Nothing ran. |
| `pera_unreachable` | pera could not be reached, and the call was never sent or only reads. |
| `outcome_unknown` | The call was sent and the connection failed before the answer. It may have run. |

Logs go to stderr with the prefix `[pera-mcp]`; stdout carries only MCP messages.

## Development

```sh
pnpm --filter pera-mcp build      # tsc to dist/
pnpm vitest run apps/mcp/src      # offline tests against an in-process fake pera
PERA_TOKEN=pat_… PERA_API_URL=http://localhost:3000 node apps/mcp/dist/index.js
```
