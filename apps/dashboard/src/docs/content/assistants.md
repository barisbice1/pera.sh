pera is a remote MCP server. Any client that can send a bearer header with its requests can use it, and nothing has to be installed.

## Set it up

Make a token on the [Assistants](/assistants) page first. It shows these same steps with your address and token already in them.

```connect
```

Then ask the assistant something like "What is in my pera wallet?". If it answers with your address and balances, it is connected.

## About the token

- It starts with `pat_` and is shown **once**. pera stores only a hash of it.
- It ends after 90 days, or sooner if you revoke it. You can have up to 50 active ones.
- Give every assistant its own. You can then see who asked last, and revoke one without touching the others.
- It lets an assistant **ask**. It cannot approve a request, change your rules, turn on auto mode or set the bridge address: the dashboard's part of the API refuses any request that carries a `pat_` token.
- Send it only in the `Authorization` header, never inside a web address.

## If it does not connect

| You see | What to do |
| --- | --- |
| `401 token_invalid` | The token is missing, mistyped, revoked or expired. Make a new one. |
| `405 method_not_allowed` | The client tried to open a stream with `GET`. Choose "HTTP" or "Streamable HTTP", not "SSE". |
| `403 origin_not_allowed` | The client runs inside a web page. pera takes requests from apps and terminals, not from other websites. |
| The tools do not show up | Restart the assistant. Most of them read their settings only when they start. |

## Clients that only start local servers

Some assistants can only start a program on your computer. For those there is a small bridge on npm, [`pera-mcp`](https://www.npmjs.com/package/pera-mcp). It needs Node.js 20 or newer, passes every call on to the same address and holds no wallet key.

```sh
PERA_TOKEN=pat_… npx -y pera-mcp@0.1.0
```

Put that command and the token in the assistant's own settings, where it asks for a local or "stdio" server. The [source](https://github.com/barisbice1/pera.sh/tree/HEAD/apps/mcp) is in the repository.
