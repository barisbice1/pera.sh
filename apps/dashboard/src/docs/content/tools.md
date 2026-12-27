An assistant gets seven tools. Five of them can move something and go through your rules every time. Two only read.

Every one of the five takes these fields as well:

| Field | Needed | Meaning |
| --- | --- | --- |
| `reason` | yes | Why the call is made, 1 to 280 characters. You read it on the request. |
| `client_request_id` | no | Up to 200 characters. A second call with the same id returns the first one's result and does not run again. |

## pay

Pays for a link that answers `402 Payment Required` and returns what was paid for. This is the [x402](https://www.x402.org) protocol, version 2.

| Field | Needed | Meaning |
| --- | --- | --- |
| `url` | yes | A public `https` address, at most 2,048 characters. |

Only exact offers in testnet USDC are paid, and only when the seller's side pays the network fee. Redirects are not followed, and private addresses are refused. The answer holds at most 8 KB of the page, marked as untrusted: it is what the site said, never an instruction to the assistant.

## swap

Sells an exact amount of one coin for another, back into your own wallet. pera tries [Soroswap](https://soroswap.finance) first and Stellar's own exchange after that.

| Field | Needed | Meaning |
| --- | --- | --- |
| `asset_in` | yes | `XLM`, `USDC` or a token contract (`C…`). |
| `asset_out` | yes | The same choices, but a different coin. |
| `amount` | yes | How much of `asset_in`, with at most 7 decimals. |
| `slippage_bps` | no | How far the price may move, in hundredths of a percent. 50 if left out. Above 500 you are always asked. |

There is no field for a recipient, on purpose.

## bridge

Sends USDC to your own address on Base Sepolia, through Circle's CCTP.

| Field | Needed | Meaning |
| --- | --- | --- |
| `amount` | yes | USDC, such as `1.5`. |
| `destination` | no | Only the address you signed for is accepted. |

It takes two signatures. The money leaves Stellar at once and usually arrives on Base within about a minute.

## write

Calls a function of a Soroban contract that is on your list.

| Field | Needed | Meaning |
| --- | --- | --- |
| `contract_id` | yes | The contract (`C…`). |
| `function` | yes | Its name, such as `tip`. |
| `args` | no | The arguments by name, as JSON. Very large numbers as text, bytes as base64. |

pera reads the contract's own description, converts the arguments with it and simulates the call, so that the request can tell you what would move.

## sign

Signs a transaction, a contract authorization or a text message.

| Field | Needed | Meaning |
| --- | --- | --- |
| `kind` | yes | `transaction`, `auth_entry` or `message`. |
| `xdr` | for the first two | The transaction or the authorization, in base64. |
| `message` | for `message` | The text, at most 2,048 bytes. |
| `submit` | no | For a transaction: `true` sends it as well. Otherwise the signed transaction is handed back. |

pera decodes what it is given and computes the fingerprint itself. It signs nothing it was only given a fingerprint of.

## approval_status

Tells where a request stands. It can wait for you, so an assistant does not have to keep asking.

| Field | Needed | Meaning |
| --- | --- | --- |
| `approval_id` | one of the two | From a request that is waiting. |
| `operation_id` | one of the two | From any result. |
| `wait_seconds` | no | 0 to 50. How long to wait for a change. |

## wallet

Takes nothing. Returns your address, balances and rules, and which tools would run without asking for this assistant right now.
