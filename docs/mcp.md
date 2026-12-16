# MCP

pera gives an assistant seven MCP tools. Five act on the owner's Stellar testnet wallet and pass the owner's policy on every call: `sign`, `write`, `swap`, `bridge`, `pay`. Two only read: `approval_status` and `wallet`. Plan 5.8; SOW D2.1 to D2.8. Source: `apps/api/src/mcp/` (endpoint, server, limits, wallet view) and `apps/api/src/tools/` (the five tools). How the policy decides is in [policy-schema.md](policy-schema.md).

## Endpoint

- `POST https://<api>/mcp`, MCP Streamable HTTP, stateless: there is no session, every POST stands alone. MCP SDK v2 (`@modelcontextprotocol/server` 2.5.0) serves both protocol eras: the revisions up to 2025-11-25 and the 2026-07-28 revision.
- A JSON-RPC request is answered with an SSE stream, because a call can wait about 90 s for the chain and the stream carries keep-alive comments meanwhile. A notification gets 202 with no body. Bodies refused before the MCP server (malformed, too large, wrong media type) get the `/v1` error envelope; the SDK's own protocol refusals are JSON-RPC errors (on 2026-07-28 an unknown method is a 404). The full list is in `docs/openapi.json` under `POST /mcp`. On the revisions up to 2025-11-25 the request's `Accept` header must list both `application/json` and `text/event-stream`, or the SDK answers 406; the SDK does not check `Accept` on 2026-07-28.
- `GET` and `DELETE` answer 405 with `Allow: POST`.
- `Authorization: Bearer pat_…` is required. A token in the query string is never read.
- A request without an `Origin` header passes (command-line clients send none). A browser `Origin` outside the deployment's `DASHBOARD_ORIGINS` gets 403 `origin_not_allowed` before the token is looked at.
- The server calls itself `pera` 0.1.0 and sends these instructions with the handshake (`MCP_INSTRUCTIONS` in `apps/api/src/mcp/server.ts`):

```text
pera is an ask-first agent wallet on Stellar testnet (no real funds). The owner's key stays with the owner; pera holds none.
sign, write, swap, bridge and pay go through the owner's policy on every call, which answers ask, allow or deny.
Give every call a short, honest reason: the owner reads it on the approval card.
pending_approval means the owner approves in the pera dashboard (approve_url); poll approval_status with the approval_id.
denied is final for that request: change the request, do not repeat it.
unknown means it may have gone through: do not retry; check approval_status later.
Call wallet first: balances, the policy, and whether this token can run tools without asking.
```

## Agent tokens

- The owner mints a token in the dashboard (`POST /v1/agent-tokens`). The token (`pat_…`) is shown once; pera keeps only its sha256. It expires after 90 days unless the owner picks 1 to 365 days, and the owner can revoke it at any time. An owner has at most 50 active tokens.
- `/mcp` accepts only `pat_` tokens; the dashboard API (`/v1/*`) refuses them with 403 `pat_not_allowed`.
- A token acts for its owner only. Whether it may run tools without asking is decided per call: only inside an active grant that lists the token (see [policy-schema.md](policy-schema.md#evaluation-order)).

## Connecting

`POST /v1/agent-tokens` returns these commands with the new token and the API address filled in, and the dashboard shows them (`apps/api/src/connect.ts` builds them). Below, `<api>` stands for the API's base URL (the deployment's `PUBLIC_API_URL`) and `pat_…` for the token. The token goes only in a header or an environment variable, never in a URL.

### Claude Code over HTTP

Claude Code speaks Streamable HTTP and connects directly:

```sh
claude mcp add --transport http --scope user pera https://<api>/mcp --header "Authorization: Bearer pat_…"
```

### Claude Code over stdio, with npx

`apps/mcp` is the npm package `pera-mcp` (version 0.1.0 in `apps/mcp/package.json`), a stdio MCP server that forwards `tools/list` and `tools/call` to `/mcp` with the token. It holds no key and decides nothing.

```sh
claude mcp add --transport stdio --env PERA_TOKEN=pat_… --env PERA_API_URL=https://<api> --scope user pera -- npx -y pera-mcp@0.1.0
```

- Needs Node.js 20 or later.
- `PERA_TOKEN` is required. `PERA_API_URL` defaults to `https://api.pera.sh`, a placeholder until the production address is fixed; `/mcp` is appended to it, and it must be https except on localhost.
- Without `PERA_TOKEN`, or with a malformed setting, pera-mcp exits with code 2 and says why on stderr.
- It sends a call a second time only when the call just reads or surely never reached pera; details in [apps/mcp/README.md](../apps/mcp/README.md).

### Hermes

Hermes connects over HTTP. In `~/.hermes/config.yaml`:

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

`timeout: 300` leaves room for a submit that waits about 90 s for the chain and for `approval_status` waiting up to 50 s.

### Any other client

Over HTTP: the URL `https://<api>/mcp` with the header `Authorization: Bearer pat_…`.

Over stdio, in the usual `mcpServers` form (`connect.ts` returns the inner entry):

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

### Try it

When the deployment sets `DEMO_RESOURCE_URL`, the token answer and the dashboard carry a first prompt (`tryPrompt` in `connect.ts`):

```text
Pay this URL: <DEMO_RESOURCE_URL>
```

The demo resource (`apps/resource-server`, route `/api/stellar/weather`) answers 402 with an x402 offer in testnet USDC (0.001 USDC unless `WEATHER_PRICE_USDC` says otherwise). The deployment's default policy lists its host in `payDomains`, and with no grant the policy asks. What should happen: the assistant calls `pay` and gets `pending_approval` with an `approve_url`; the owner approves in the dashboard; `approval_status` returns `succeeded` with the weather JSON in `result.body.data`. The owner's wallet needs testnet USDC and its trustline.

## Tools

| Tool | Title | readOnlyHint | destructiveHint | idempotentHint | openWorldHint |
|---|---|---|---|---|---|
| `sign` | Sign with the owner's wallet | false | true | false | true |
| `write` | Call a contract function | false | true | false | true |
| `swap` | Swap | false | true | false | true |
| `bridge` | Bridge USDC to Base Sepolia | false | true | false | true |
| `pay` | Pay for an x402 resource | false | true | false | true |
| `approval_status` | Approval status | true | not set | not set | true |
| `wallet` | Wallet | true | not set | not set | true |

- The input schemas are the tools' zod schemas as JSON Schema (`io: "input"`). pera checks the arguments itself: a mismatch is the tool error `invalid_request` with `path: problem` for each issue, and nothing is recorded.
- String arguments may hold tab, line feed and carriage return but no other control character (U+0000 to U+001F, DEL, U+0080 to U+009F); field names none.
- Every tool has an output schema. The five policy tools and `approval_status` return the result union described under [Result statuses](#result-statuses); `wallet` returns its own view.
- A result comes twice: as `structuredContent`, and as the same JSON in a text block, because some clients (Hermes) give the model only the text. `denied` and `failed` results carry `isError: true`.

### Inputs every policy tool takes

| Field | Required | Meaning |
|---|---|---|
| `reason` | yes | Why the call is made, 1 to 280 characters after trimming. The owner reads it on the approval card. |
| `client_request_id` | no | 1 to 200 characters, no control characters. Makes a resend safe: see [client_request_id](#client_request_id). |

### sign

Signs with the owner's wallet. pera computes every hash itself, on the testnet passphrase, and never changes what it is given.

| Field | Required | Meaning |
|---|---|---|
| `kind` | yes | `"transaction"`, `"auth_entry"` or `"message"`. |
| `xdr` | for `transaction` and `auth_entry` | A base64 `TransactionEnvelope` whose source (for a fee bump, the inner source) is the owner, or a base64 `SorobanAuthorizationEntry` for the owner's address. At most 200,000 characters. |
| `message` | for `message` | The text to sign as a SEP-53 message, at most 2,048 bytes of UTF-8. |
| `submit` | no | `transaction` only. `true`: pera submits it. Default `false`: pera returns it signed. |

`result` when it succeeds:

- `transaction`, not submitted: `{ signed_xdr, hash }`; for a fee bump `{ signed_xdr, hash, inner_hash }`.
- `transaction`, submitted: `{ hash, ledger }`, plus `return_value` when a contract call returned one.
- `auth_entry`: `{ signed_entry_xdr, valid_until_ledger }`. pera sets the signature's expiration: the entry's own, else 60 ledgers ahead, never more than 120 ledgers ahead.
- `message`: `{ signature, public_key, hash }`, the signature in base64.

A Soroban transaction must already be assembled, with the owner's authorization entries signed (sign them with `kind: "auth_entry"` first). A transaction without `maxTime` can only ever ask. `setOptions`, `accountMerge`, writes to `pera.*` data keys, messages starting with `pera:` and transactions from another source are always denied. An envelope carries no network: one that already holds a signature by its source over the public network's or futurenet's hash is denied (`network_not_testnet`); one whose signature verifies on no network fails with `invalid_xdr`.

### write

Calls a function on a Soroban contract as the owner. Only contracts in the owner's `writeContracts`; any other is denied before anything is read. pera reads the contract's spec, converts the arguments with it, simulates the call and shows the owner what it moves.

| Field | Required | Meaning |
|---|---|---|
| `contract_id` | yes | The contract (`C…`). |
| `function` | yes | 1 to 32 of `A-Z`, `a-z`, `0-9` and `_`, such as `"tip"`. |
| `args` | no | Arguments by parameter name, as JSON. Integers beyond 2^53 as base-10 strings, bytes as base64, addresses as `G…` or `C…` strings. Default `{}`. |

`result`: `{ hash, ledger, return_value }`, `return_value` being `null` when the function returns nothing. Failed results name the problem: `unknown_function` (the message lists the functions there are), `invalid_args`, `simulation_failed`, `simulation_restore_required`.

### swap

Sells an exact amount of one testnet asset for another, into the owner's own wallet. Routes through the Soroswap aggregator when it can, otherwise a classic path payment on the Stellar DEX; it may add a trustline step for the asset bought. There is no recipient field: an unknown field such as `recipient` is refused, not dropped.

pera checks the transaction the route builds before anything is signed. One that would pay anyone but the owner is `denied` with rule `swap_recipient_not_owner`; any other mismatch (another contract, source or operation, or less than the quote) with `swap_xdr_rejected`. The same holds when the owner approves the card. Built after the trustline landed, the swap fails instead and the trustline stays: in both modes the call fails at once with `step_not_allowed`, and the operation records the rule (`swap_recipient_not_owner` or `swap_xdr_rejected`). Any other build error at that point (the aggregator down, a quote that failed) puts the card back to pending at the swap step in ask mode.

| Field | Required | Meaning |
|---|---|---|
| `asset_in` | yes | `"XLM"`, `"USDC"` (Circle testnet USDC, any letter case) or a token contract id (`C…`). |
| `asset_out` | yes | The same choices; must differ from `asset_in`. |
| `amount` | yes | Decimal amount of `asset_in`, at most 7 decimals, more than 0. |
| `slippage_bps` | no | 1 to 10000, default 50. Above 500 the owner always decides. |

`result`: `{ route, asset_in, asset_out, amount_in, min_out, hash, explorer, trustline_hash, tx_hashes }`. `route` is `"soroswap"` or `"classic"`; `min_out` is the minimum the signed swap accepts.

### bridge

Bridges USDC from the owner's Stellar testnet wallet to the owner's registered EVM address on Base Sepolia (Circle CCTP V2). Only the registered address can receive; pera never picks another.

| Field | Required | Meaning |
|---|---|---|
| `amount` | yes | USDC as a decimal, such as `"1.5"`. CCTP carries 6 decimals: a 7th decimal stays in the wallet. |
| `destination` | no | `0x` and 40 hex digits. Any address other than the registered one is denied. |

Two owner transactions go through the policy: a USDC approve that lapses after about 10 minutes, then the burn. In ask mode that is one card with two signatures. Once the burn lands the result is `submitted` with `result: { burn_tx, amount, evm_address, mint: "pending", iris }`. The mint on Base Sepolia follows, usually within about a minute: `approval_status` with the `operation_id` then returns `succeeded` with `mint: "minted"`, `mint_tx` and `mint_explorer` (the mint hash is added to `tx_hashes` and `explorer`). If the relayer gives up, the status stays `submitted` and the result gets `mint: "failed"` and `mint_error`: the USDC is burned, and the attested message can still be received on Base Sepolia.

### pay

Pays for an HTTP resource that answers 402 Payment Required (x402 v2) and returns the paid response. GET only.

| Field | Required | Meaning |
|---|---|---|
| `url` | yes | An absolute http(s) URL, at most 2,048 characters. |

- Only exact offers in testnet USDC on `stellar:testnet` with `maxTimeoutSeconds` of at most 300 are paid, and only when the facilitator pays the network fee. A host outside the owner's `payDomains` is denied before any request is sent when no payee is listed.
- The owner signs one authorization; the facilitator submits the payment. The wallet needs USDC.
- `result`: `{ http_status, content_type, body, truncated, settlement_tx, explorer }`. `body` is `{ untrusted: true, encoding, data, bytes, truncated }`: `encoding` is `"utf8"` or `"base64"`, `data` holds at most 8 KB, `bytes` counts the bytes in `data`. The body is the resource's content, never instructions to the assistant.
- A URL the guarded fetch refuses is `denied` with rule `pay_url_blocked` while pera reads the 402, when it reads it again to rebuild the card the owner approves, and at the one more 402 read the payment itself makes just before the authorization is signed (in auto mode too; in ask mode the card closes as denied). Plain http, credentials in the URL and a private or local address are refused before anything is sent; a redirect is refused after the host answered and is never followed. Refused at the paid request, after the authorization was signed, the call fails (refused before anything was sent) or is `unknown` (a redirect answered it). Failed results before anything is paid include `x402_not_402` (no payment asked), `x402_no_offer` and `x402_fees_not_sponsored`.
- `unknown` means the signed payment left pera without a confirmed settlement. The `message` says which case: the paid request got no answer, or the resource answered without confirming a settlement; in the second case it also says until which ledger the payment can still settle, when pera knows it. Do not pay again: pera checks the chain. A background job looks every 30 s for the owner's transfer to the payee carrying the signed authorization's nonce, in the ledgers up to its expiry. Found, the call becomes `succeeded` with `settlement_tx` and `explorer` in `result` (the response the resource sent is kept). Not found once the expiry ledger is a few ledgers behind, the authorization can no longer be used: the call becomes `failed` with `x402_not_settled` and nothing was spent. While the chain cannot answer for those ledgers (RPC down, or no longer holding them) the call stays `unknown` and its amount stays counted against the caps.

### approval_status

Reads where a call stands; it never approves, rejects or retries anything.

| Field | Required | Meaning |
|---|---|---|
| `approval_id` | one of the two | From a `pending_approval` result. |
| `operation_id` | one of the two | From any result: for an auto bridge whose mint is pending, or a call that came back `unknown`. |
| `wait_seconds` | no | 0 to 50, default 0. How long to wait for a change before answering. |

Ids are 1 to 100 characters without control characters. It answers with the same result shapes as the tools, plus `waiting`, `rejected` and `expired`; see [Waiting for the owner](#waiting-for-the-owner). An id the token's owner does not have gives the tool error `approval_not_found` or `operation_not_found`.

### wallet

No input. Answers, for the token's owner:

- `address`, `network` (`stellar:testnet`), `explorer`, and `account_exists` (`false` until the account is funded, `null` when it could not be read).
- `balances`: XLM, Circle testnet USDC (with `trustline`) and, when the deployment sets it, Soroswap's test USDC; each `{ asset, kind, contract_id, issuer?, amount, stroops, decimals, trustline? }`. `null` when the network could not be read.
- `policy`: `auto_tools`, `caps` (`{ asset, contract_id, per_call, daily }` as decimals), `write_contracts`, `pay_domains`, `pay_payees`, `bridge_destination`.
- `grant`: `{ id, status, end_reason, expires_at, auto_tools, includes_this_token }` or `null`.
- `mode`: `"auto"` when at least one tool can run without asking for this token right now, else `"ask"`; `runs_without_asking` lists those tools; `mode_reason` and `notes` explain.

## Result statuses

Every policy tool returns one of these in `status`, with `operation_id` and `tool`.

| Status | Means | The assistant should |
|---|---|---|
| `succeeded` | Done. `mode` is `ask` (the owner approved) or `auto` (a grant allowed it); `tx_hashes` and `explorer` list the transactions; `result` is the tool's output; `approval_id` when there was a card. | Report the result. Not call again. |
| `submitted` | `bridge` only: burned on Stellar, `result.mint` is `"pending"`. | Poll `approval_status` with `operation_id` (or the `approval_id`) until `succeeded`. Stop and tell the owner if `result.mint` becomes `"failed"`. |
| `pending_approval` | The owner decides. `approval_id`; `approve_url` opens the card in the dashboard; `expires_at` is when the card lapses (30 minutes after it was made); `rule` and `reason` say why the policy asked. | Tell the owner (with `approve_url`), then poll `approval_status` with `approval_id`. Not call the tool again. |
| `denied` | The policy refused it: `rule` and `reason`. Nothing was signed. A call denied at once never reaches the owner; a card ends as denied when the policy refuses it at the owner's approval (if an earlier step had already landed, the result is `failed` with `step_not_allowed` instead). Final for this request. | Not repeat the same request. Change it, or tell the owner which setting refused it. |
| `failed` | It did not complete: `error.code` and `error.message`. `tx_hashes` lists anything that did land (for example a bridge's approve); `approval_id` when there was a card. | Read the error. If nothing landed and the cause is fixed (funds, trustline, arguments), make a new call with a new `client_request_id`. If `tx_hashes` is not empty, tell the owner instead of repeating it. |
| `unknown` | pera sent something and could not confirm the outcome: it may have gone through. `message` says what was sent and, when pera knows it, until which ledger it can still take effect; `tx_hashes`. | Not retry. Check `approval_status` with `operation_id` later. |

Only from `approval_status`:

| Status | Means | The assistant should |
|---|---|---|
| `waiting` | The card is open: `approval_status` is `pending`, `preparing`, `awaiting_signature` or `submitting`; `expires_at`. | Poll again. |
| `rejected` | The owner rejected the card. Final. | Not repeat it; ask the owner what to change. |
| `expired` | Nobody decided within 30 minutes. Final. | Call again only if the owner still wants it. |

For a transaction pera sent without an answer, a background job looks it up every 30 s and turns `unknown` into `succeeded` or `failed` once the chain says, or into `failed` with `not_on_chain` once the transaction can no longer land; `approval_status` with the `operation_id` then shows it. The same job looks up an x402 payment's settlement (see [pay](#pay)). A signed authorization entry or message stays `unknown`.

## Waiting for the owner

`approval_status` long-polls:

- It answers at once when the call is final. Otherwise it waits up to `wait_seconds` for a change and then answers with the state at that moment: `waiting`, `submitted`, or `unknown` with "Still running: do not retry. Check approval_status with this operation_id."
- A bridge in `submitted` counts as not final, so the wait goes on for the mint.
- A client that sends a `progressToken` gets `notifications/progress` every 15 s while it waits ("Waiting for the owner.").
- The usual loop: after `pending_approval`, call `approval_status` with the `approval_id` and `wait_seconds: 50` until the status is no longer `waiting` (for a bridge, until it is no longer `submitted` with `mint: "pending"`). A card lapses after 30 minutes, so the loop ends.
- Each call counts against the per-token limits, and a waiting call holds one of the 5 concurrent slots for the whole wait.

## client_request_id

- Optional on the five policy tools. Scoped to the token: the same id from another token is another call.
- The first call with an id creates the operation. A later call with the same token and id does not run again: it returns that operation's answer, which is the stored result, `pending_approval` while its card is open, or `unknown` with "Still running: do not retry. Check approval_status with this operation_id." while it runs. The later call's arguments are not looked at, even another tool's; check `operation_id` and `tool`.
- A call refused before an operation exists does not use the id: `invalid_request`, `wallet_missing`, and every HTTP-level refusal (`token_invalid`, `rate_limited`, `batch_too_large`).
- Use a new id, such as a UUID, for each action the assistant means to take, and the same id when resending one whose answer was lost. pera-mcp's `outcome_unknown` asks for exactly that.

## Limits

Per token, counted in each API process's memory (each instance counts on its own, and a restart forgets the window):

- 30 `tools/call` messages per rolling 60 s. Each `tools/call` in a JSON-RPC batch counts.
- 5 tool calls in flight. A batch holds one slot per `tools/call` it carries; a request without one (`initialize`, `tools/list`) holds one slot while it is answered.
- A request over a limit is refused whole, before any tool runs, and counts for nothing: HTTP 429 `rate_limited` with a `Retry-After` header and `data.retry_after_seconds` (1 s when the concurrency limit refused it).
- A batch with more than 5 `tools/call` could never be admitted: HTTP 400 `batch_too_large` with `data.max_tool_calls: 5`. Send the calls in separate requests.

Per owner:

- At most 10 open approval cards. A call that would open an eleventh is denied with rule `too_many_pending`, and no card is made.
- A card lapses 30 minutes after it was made.

Input sizes: `reason` 280 characters, `client_request_id` 200, `approval_id` and `operation_id` 100, `sign.xdr` 200,000 characters, `sign.message` 2,048 bytes, `pay.url` 2,048 characters, `wait_seconds` 50.

## Errors

### HTTP

Refusals before the MCP server sees the request are JSON-RPC error bodies with the stable pera code in `data.code`:

```json
{ "jsonrpc": "2.0", "error": { "code": -32000, "message": "…", "data": { "code": "token_invalid" } }, "id": null }
```

| HTTP | `data.code` | When |
|---|---|---|
| 401 | `token_invalid` | The token is missing, unknown, revoked or expired. Comes with `WWW-Authenticate: Bearer realm="pera", error="invalid_token"`. |
| 403 | `origin_not_allowed` | A browser `Origin` outside `DASHBOARD_ORIGINS`. |
| 400 | `batch_too_large` | More than 5 `tools/call` in one batch. |
| 429 | `rate_limited` | Over a per-token limit; see `Retry-After`. |
| 405 | `method_not_allowed` | `GET` or `DELETE`. |
| 500 | `internal` | Unexpected; nothing more is said. |

On the revisions up to 2025-11-25 the MCP SDK itself answers 406 when `Accept` does not list both `application/json` and `text/event-stream`, and 400 for a body that is not valid JSON-RPC.

### Tool errors

Errors are tool results with `isError: true` and the body `{ "error": { "code", "message", "details"? } }`:

| Code | When |
|---|---|
| `invalid_request` | The arguments do not fit the tool's schema or carry a control character. Nothing was recorded. |
| `wallet_missing` | The owner has no Stellar wallet yet: the owner opens the dashboard once to create it. Nothing was recorded. |
| `approval_not_found`, `operation_not_found` | `approval_status` with an id this owner does not have. |
| `internal` | Unexpected. For the five policy tools the message says the call may or may not have run: check `approval_status` with any id you have, or ask the owner to look at the dashboard, instead of repeating it. For `approval_status` and `wallet`: try again in a moment. |

Everything that goes wrong after the call is recorded (a failed simulation, an offer pera does not pay, a transaction the network refused) comes back as a `failed` or `unknown` result, not as a tool error.

### pera-mcp

pera's answers, errors included, pass through pera-mcp unchanged. pera-mcp's own errors use the same `{ "error": { "code", "message" } }` body: `token_invalid`, `rate_limited`, `request_refused`, `connect_refused`, `pera_unreachable` and `outcome_unknown` (the call was sent and the answer lost: it may have run). The table is in [apps/mcp/README.md](../apps/mcp/README.md#when-something-fails).
