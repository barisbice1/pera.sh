## Limits

| What | How much |
| --- | --- |
| Tool calls, per token | 30 in any 60 seconds |
| Tool calls at the same time, per token | 5 |
| Requests waiting for the owner | 10 |
| Active assistants, per owner | 50 |
| `reason` | 280 characters |
| `url` for pay | 2,048 characters |
| `message` for sign | 2,048 bytes |

A call over the first two is refused before anything runs. The answer is `429` with a `Retry-After` header.

## Refused at the door

These come back as HTTP errors, with the code in `error.data.code`.

| HTTP | Code | Why |
| --- | --- | --- |
| 401 | `token_invalid` | The token is missing, unknown, revoked or expired. |
| 403 | `origin_not_allowed` | The request came from a website that is not the dashboard. |
| 400 | `batch_too_large` | More than 5 tool calls in one batch. |
| 405 | `method_not_allowed` | Only `POST` is used. There is no stream to open with `GET`. |
| 429 | `rate_limited` | Over a limit. Wait as long as `Retry-After` says. |

## Refused by the tool

These come back as tool results with `isError: true`. Nothing was recorded.

| Code | Why |
| --- | --- |
| `invalid_request` | The arguments do not fit. The message names the field. |
| `wallet_missing` | The owner has no wallet yet and has to open the dashboard once. |
| `approval_not_found`, `operation_not_found` | This owner has no such request. |
| `internal` | Something unexpected. For the five tools that move something: it may have run, so check before repeating it. |

## Common failures

A request that was recorded and then did not work has the status `failed`, with one of these in `error.code`.

| Code | What it means |
| --- | --- |
| `no_route` | There is no market for that pair and amount right now. The testnet is thin. |
| `x402_not_402` | The link did not ask for a payment. |
| `x402_no_offer` | It asked for one that pera does not pay, such as another coin or network. |
| `x402_not_settled` | The payment was signed, never arrived, and can no longer be used. Nothing was spent. |
| `unknown_function` | The contract has no such function. The message lists the ones it has. |
| `simulation_failed` | The network says the call would fail. |
| `step_not_allowed` | A later step no longer fit the rules. What already went through stays. |
