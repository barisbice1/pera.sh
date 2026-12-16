# Dev mock

`pnpm dev:mock` runs the real pera API (routes, authentication, policy, approvals, grants, events, MCP server) on the offline test kit, so the dashboard can be built without Privy, Stellar testnet, x402 or Circle. Plan 6.1 ("OpenAPI ve mock sunucu"). The contract is [openapi.json](openapi.json) (`pnpm openapi`); its examples come from the same kit.

Source: `scripts/dev-mock.ts`, `scripts/lib/dev-mock/`. Test: `scripts/dev-mock.test.ts`.

## Run it

From the repo root:

```sh
pnpm dev:mock                               # http://127.0.0.1:8787, for a dashboard on http://localhost:5173
pnpm dev:mock --write-tokens .env.mock      # also write the tokens to .env.mock (.env.* is gitignored)
pnpm dev:mock --frozen                      # the clock moves only on POST /__dev/clock
PORT=9000 pnpm dev:mock                     # another port (0 picks a free one)
DASHBOARD_ORIGINS=http://localhost:5173,http://localhost:4173 pnpm dev:mock
LOG_LEVEL=info pnpm dev:mock                # log every request (method, path, status; never headers)
```

`pnpm exec tsx scripts/dev-mock.ts` runs the same with the same flags. It listens on 127.0.0.1 only: `/__dev/sign` hands out a working owner signature to whoever asks. The `/__dev` routes also answer only requests whose `Host` is `127.0.0.1:<port>` or `localhost:<port>` (anything else gets 403 `host_not_allowed`), so a web page that rebinds its own name to 127.0.0.1 cannot drive them from your browser. State lives in memory; every start seeds a fresh world, Ctrl-C ends it. `DASHBOARD_ORIGINS` sets CORS and the `/mcp` Origin check, as in production.

## What it seeds

Through the API itself, the way the dashboard and an assistant would; only Circle's faucet, which is not part of the API, is played by the kit:

- One owner: a fake Privy user with a Stellar wallet, bootstrapped, funded by the fake Friendbot, with a USDC trustline and 20 USDC from the fake Circle faucet.
- The deployment's default policy, saved (version 1).
- Two agent tokens: "Claude Code" (90 days) and "Hermes" (30 days).
- A registered bridge destination, `0xba5eba5eba5eba5eba5eba5eba5eba5eba5eba5e` (Base Sepolia).
- History: a `write` the owner approved (succeeded), a `write` to an unlisted contract (denied, `write_allowlist`), a `pay` to an unlisted host (denied, `pay_allowlist`).
- Two cards waiting for the owner: `pay` 0.01 USDC for `http://demo.pera.test:4021/weather?city=Ankara`, and `bridge` 1 USDC to Base Sepolia, which takes two signatures (USDC approve, then the CCTP burn).

The start banner prints the card ids; `GET /__dev/state` lists them with their status.

## Tokens

| Token | Where it goes | Production counterpart |
|---|---|---|
| Identity token (`fake-identity-token.<n>.did:privy:fake-user-1`) | `Authorization: Bearer <token>` on every `/v1` route | The owner's Privy identity token, never the access token |
| Agent token (`pat_…`, "Claude Code") | `Authorization: Bearer pat_…` on `/mcp` | A token minted with `POST /v1/agent-tokens` |

Both are the kit's own fakes and work only against the running mock. The identity token does not expire. The agent tokens expire on the kit clock, as real ones do: "Hermes" after 30 days, "Claude Code" after 90. A `/__dev/clock` jump moves that clock, so one 30-day jump ends Hermes and three end Claude Code (`/mcp` then answers 401 `token_invalid`, and `/__dev/agent-call` reports that inner `"status":401`); mint a new one with `POST /v1/agent-tokens`. They are printed at start, returned by `GET /__dev/state`, and written to a file only with `--write-tokens <file>` (mode 600, dotenv lines):

```sh
# pera dev mock (http://127.0.0.1:8787): FAKE tokens, valid only against that mock process while it runs.
PERA_API_URL=http://127.0.0.1:8787
PERA_DEV_IDENTITY_TOKEN=fake-identity-token.3.did:privy:fake-user-1
PERA_DEV_OWNER_ADDRESS=G…
PERA_TOKEN=pat_…                # what pera-mcp (apps/mcp) reads, with PERA_API_URL
# agent token "Claude Code"
PERA_DEV_AGENT_TOKEN_1=pat_…
# agent token "Hermes"
PERA_DEV_AGENT_TOKEN_2=pat_…
```

An MCP client connects as in production, to the mock's address:

```sh
claude mcp add --transport http pera-mock http://127.0.0.1:8787/mcp --header "Authorization: Bearer pat_…"
```

## Dev routes

`/__dev` lives on the mock's own Fastify instance; apps/api has no such routes. They stand in for what happens outside pera: the owner's actions in the browser through Privy, an assistant, and time. No token needed, but `Host` must be `127.0.0.1:<port>` or `localhost:<port>` (else 403 `host_not_allowed`); same CORS as the API; errors in the API's envelope (`{ "error": { "code", "message", "details" } }`).

| Route | Body | Stands in for | Answer |
|---|---|---|---|
| `POST /__dev/sign` | `{"hashHex":"<64 hex, 0x optional>"}` | Privy `signRawHash` in the browser | `{"signature":"0x<128 hex>","address":"G…","fake":true}` |
| `POST /__dev/signers` | `{"action":"add"}` or `{"action":"remove"}` | The owner's `addSigners` / `removeSigners` with pera's key quorum | `{"signers":[{"signerId","policyIds","isPera"}]}` |
| `POST /__dev/agent-call` | `{"tool":"write","arguments":{…},"agent":"Hermes"}` (`agent` optional: name or id, default "Claude Code") | An assistant's `tools/call` over `/mcp` | `{"agent":{…},"status":200,"result":<ToolResult>,"isError":false,"rpcError":null}` |
| `POST /__dev/clock` | `{"advanceMs":60000}` (up to 30 days) | Time passing | `{"mode","now","ledger","offsetMs","jobs":{"grantsEnded","approvalsChanged","unknownResolved","minted","notified"}}` |
| `GET /__dev/state` | | | Owner, tokens, card ids, the clock, every card with its status |

`/__dev/agent-call` goes through the real `/mcp` route, so a card it opens reaches the dashboard's stream (`approval.requested`) like one from a real assistant. The tool arguments are the MCP tools' (see `tools/list` in openapi.json or [mcp.md](mcp.md)), for example:

```json
{"tool":"write","arguments":{"contract_id":"CDPN5XW633PN5XW633PN5XW633PN5XW633PN5XW633PN5XW633PN4I4N","function":"ping","args":{"note":"hi"},"reason":"Check the demo contract"}}
{"tool":"pay","arguments":{"url":"http://demo.pera.test:4021/weather?city=Izmir","reason":"Weather for the user's trip"}}
{"tool":"bridge","arguments":{"amount":"1","reason":"Move 1 USDC to the user's Base Sepolia address"}}
```

## Flows

Wherever production asks Privy for the owner's signature, the mock takes `POST /__dev/sign` with the same `hashHex`.

- **Approve a card.** `POST /v1/approvals/{id}/prepare` → `approval.signingRequests[].hashHex` → one `/__dev/sign` each → `POST /v1/approvals/{id}/signatures {"signatures":[…]}`. The answer is the card: `succeeded`, or `awaiting_signature` with `next: true` for the next step (the bridge card's burn), which is signed the same way. `refreshed: true` from prepare means the card changed (or was denied) instead: show the new card.
- **Owner transactions** (the USDC trustline, a grant's kill switch, clearing a grant's record): the route returns the transaction as `xdr` and `hashHex` (under `tx` for kill and signer-cleared); sign `hashHex`; `POST /v1/owner-tx/submit {"xdr","signature"}`.
- **Bridge destination.** `POST /v1/bridge-destination {"address"}` → `{evmAddress, message, hashHex}`; sign `hashHex` (the SEP-53 hash of the message); `POST /v1/bridge-destination/confirm {"address","signature"}`.
- **Auto grant.** `PUT /v1/policy` with `autoTools` (for example `["pay","write"]`) → `POST /v1/grants {"days" or "seconds","agentTokenIds"}` (`seconds` works on the mock, from 1, to watch a grant expire; production refuses it) → sign `tx.hashHex` → `POST /v1/grants/{id}/record {"xdr","signature"}` → `POST /__dev/signers {"action":"add"}` → `POST /v1/grants/{id}/activate`. An `/__dev/agent-call` inside the rules then runs without asking (`mode: "auto"`). End it with `POST /v1/grants/{id}/kill` (sign and submit the returned transaction), or `/__dev/signers {"action":"remove"}` plus `POST /v1/grants/{id}/signer-removed`.
- **Live updates.** `POST /v1/events/ticket` → `new EventSource("http://127.0.0.1:8787/v1/events/stream?ticket=…")`; reconnect with a new ticket and `&cursor=<last event id>`.

## Time

The API and the fake chain read time from one kit clock. In the default live mode it follows the wall clock (a ledger closes every 5 s), and `POST /__dev/clock` jumps it ahead; `--frozen` keeps it still except for `/__dev/clock`. The API's own jobs run as in production (card expiry every 15 s, grant expiry every 30 s, bridge notices every 5 s), and `/__dev/clock` runs them once right after the jump. What that gives:

- Cards expire 30 minutes after they were opened: `{"advanceMs":1800000}` expires every open card.
- Grants expire at their `expiresAt`.
- Agent tokens expire at theirs: one 30-day jump ends "Hermes", three end "Claude Code" (see Tokens).
- A bridge burn is minted by the fake relayer once 30 s of kit time have passed; `bridge.minted` follows.
- The seed runs a minute in the past in live mode, so the history has believable timestamps.

## What is fake

| Part | In the mock |
|---|---|
| Privy | `FakePrivyGateway`: identity tokens, the owner's wallet (an in-memory test keypair stands in for Privy's key), signers, pera's raw_sign. |
| Stellar testnet | `FakeChain`: an in-memory ledger with balances, trustlines, sequences, simulation and submission; Friendbot; Circle's USDC faucet (20 USDC at seed). |
| Contracts | pera's demo contract (`ping`, `tip`), the USDC contract's `approve` and the CCTP TokenMessengerMinter's `deposit_for_burn`, played as in the API's tests. |
| x402 | `@pera/x402/testing`'s resource, facilitator and RPC on a loopback port behind `http://demo.pera.test:4021` (always 0.01 USDC; a canned weather body). |
| Circle Iris, the relayer, Base Sepolia | Fake: the relayer marks the burn minted with a made-up mint hash. |
| Soroswap and the DEX | The kit's fake Soroswap API answers without a usable quote: `swap` comes back `failed` (`no_route`). |
| Database | PGlite in memory. |

Real: everything in apps/api, from the HTTP layer to the policy engine and the MCP server. The dashboard's Privy login is the one step the mock skips: use the printed identity token instead.
