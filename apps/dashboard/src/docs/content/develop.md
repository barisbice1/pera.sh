Everything is in one repository: [github.com/barisbice1/pera.sh](https://github.com/barisbice1/pera.sh).

## Run it without any account

The dev mock runs the real API, with the real rules and the real MCP server, on a make-believe Stellar and a make-believe Privy. You need Node.js 22 and pnpm.

```sh
git clone https://github.com/barisbice1/pera.sh
cd pera.sh
pnpm install
pnpm dev:mock
```

In a second terminal, start the dashboard and open `http://localhost:5173`:

```sh
pnpm --filter @pera/dashboard dev
```

The mock starts with a funded wallet, two assistants and two requests that are waiting. Its state lives in memory, so stopping it clears everything.

## Pretend to be an assistant

The mock has a door for this. The call goes through the real MCP server:

```sh
curl -X POST http://127.0.0.1:8787/__dev/agent-call \
  -H 'content-type: application/json' \
  -d '{
    "tool": "pay",
    "arguments": {
      "url": "http://demo.pera.test:4021/weather?city=Izmir",
      "reason": "Weather for the trip on Friday"
    }
  }'
```

Or connect a real assistant to `http://127.0.0.1:8787/mcp` with one of the tokens the mock prints when it starts.

## Make time pass

```sh
curl -X POST http://127.0.0.1:8787/__dev/clock \
  -H 'content-type: application/json' -d '{"advanceMs":1800000}'
```

Half an hour later, every open request has run out of time.

## Checks

```sh
pnpm typecheck
pnpm test             # offline, includes what an assistant cannot do
pnpm check:custody    # no Stellar key handling in production code
```

## How it fits together

| Part | What it does |
| --- | --- |
| `apps/api` | The MCP server, the dashboard's API, and the jobs behind them |
| `apps/dashboard` | This site: landing page, dashboard and docs |
| `apps/relayer` | Delivers bridge transfers on Base |
| `apps/mcp` | The local bridge for clients that need one |
| `apps/resource-server` | A small paid link to try `pay` on |
| `packages/policy` | The rules. Pure functions, no network, used by the API and by this site |

Longer documents are in the [`docs`](https://github.com/barisbice1/pera.sh/tree/HEAD/docs) folder: the [architecture](https://github.com/barisbice1/pera.sh/blob/HEAD/docs/architecture.md), the [policy schema](https://github.com/barisbice1/pera.sh/blob/HEAD/docs/policy-schema.md) and the [MCP server](https://github.com/barisbice1/pera.sh/blob/HEAD/docs/mcp.md).
