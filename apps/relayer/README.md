# @pera/relayer

The Base Sepolia mint relayer for pera's bridge tool (plan 5.7, SOW D2.6). The bridge tool burns USDC
on Stellar testnet with Circle CCTP V2 (domain 27 → 6) and writes a `bridge_transfers` row with status
`burned`. This process takes each burned row to Base Sepolia: it waits for Circle's attestation and
submits `receiveMessage` on MessageTransmitterV2. The mint recipient is fixed inside the attested
message (the owner's registered EVM address), so the relayer can only deliver the USDC there.

## Its one secret

`RELAYER_EVM_PRIVATE_KEY` is the relayer's Base Sepolia gas key. It is a second key next to the owners'
Privy wallets (G3). It pays mint gas with testnet ETH and never holds user funds: the USDC goes from the
message straight to the owner's address.

- `src/app.ts` is the only production code in the repo that turns an EVM key into an account
  (`privateKeyToAccount`; `pnpm check:custody` allows it under `apps/relayer` and in tests only). The key
  stays inside viem's account closure.
- `src/main.ts` removes the variable from `process.env` right after reading it, and takes only the
  variables below from the repo `.env`: a `.env` shared with the API also holds the API's secrets, and
  none of them enters the relayer process.
- The relayer never logs the key, the database URL (it carries a password) or the RPC URL (it may carry
  an API key). Logs show the gas account's address and hosts. Environment errors name the variable and
  the rule, never the value.

## Environment

| Variable | Required | Default | |
| --- | --- | --- | --- |
| `DATABASE_URL` | yes | | Postgres URL of the restricted `pera_relayer` role. `RELAYER_DATABASE_URL` is accepted too and wins when both are set, so one shared `.env` can hold the API's `DATABASE_URL` as well. |
| `RELAYER_EVM_PRIVATE_KEY` | yes | | `0x` + 64 hex. |
| `BASE_SEPOLIA_RPC_URL` | no | `https://sepolia.base.org` | |
| `POLL_MS` | no | `5000` | Loop interval (500-60000), also the base of the retry backoff. |
| `IRIS_URL` | no | `https://iris-api-sandbox.circle.com` | |
| `LOG_LEVEL` | no | `info` | |

The process environment wins; the repo `.env` fills only what it leaves unset (empty values count as
unset). In production give the relayer its own `RELAYER_DATABASE_URL` (the restricted role below): a
plain `DATABASE_URL` is the API's, with far more rights.

The relayer needs Postgres: it cannot share the API's embedded PGlite. The bridge therefore completes
only when the API runs on Postgres too.

### Database role

Create the role once, after migrations, with `packages/db/sql/relayer-role.sql`. `pera_relayer` can
read `bridge_transfers` and update only `status, nonce, message, attestation, mint_tx, attempts,
last_error, updated_at`. It cannot read users, wallets, policies, grants, tokens, operations or events,
and it cannot change the amount, the mint recipient, the domain or the burn hash (the API writes those).

## Running

```sh
pnpm dev:relayer                       # tsx watch src/main.ts
pnpm --filter @pera/relayer start      # tsx src/main.ts
```

SIGINT or SIGTERM stops it gracefully: the row in progress finishes, then the database closes. A second
signal exits at once.

## What a tick does

Every `POLL_MS` the relayer reads up to 500 burned rows (oldest first, all users) and tries each one
whose backoff has passed. For one row:

1. Iris `GET /v2/messages/27?transactionHash=<burn hash>`.
2. The attested message must be exactly the recorded burn: destination domain 6, the row's
   `mint_recipient` and amount, and pera's fixed values for the rest (source domain 27, Stellar
   TokenMessengerMinter, Base Sepolia TokenMessengerV2, USDC, zero destination caller, finality 2000,
   no hook data). More than one message in the burn transaction is refused too.
3. `usedNonces(nonce)` on MessageTransmitterV2: a used nonce is never sent again.
4. `receiveMessage(message, attestation)` from the gas account.

The checks and the mint are `@pera/cctp` (`relayBurn`, `createBaseMinter`). This app schedules them and
writes the outcome:

| Outcome | Row |
| --- | --- |
| Minted (by this relayer, or the nonce was already used and Iris reports the mint hash) | `minted` with `mint_tx`, plus `nonce`, `message`, `attestation` |
| Iris has not attested yet | attempt counted, `last_error` says why; tried again after the backoff |
| Mint sent, no receipt yet | attempt counted; the next try reads `usedNonces` first, so it never mints twice |
| Nonce used but no mint hash known yet | attempt counted, never given up (the USDC has arrived); waits for Iris to report the hash |
| Mint reverted, Iris or Base Sepolia unreachable | attempt counted; tried again after the backoff |
| Attested message is not the recorded burn | `failed` at once, nothing sent; what Iris attested is kept |
| Not a burn to Base Sepolia | `failed` at once |
| 60 attempts used up | `failed`, `last_error` says why |

Backoff: the first 12 attempts follow the poll interval (one minute at 5 s), then the wait doubles up
to 10 minutes. With the defaults a transfer is given up after about 7 hours. A failed transfer is
still recoverable: the burn is final on Stellar and, because the destination caller is zero, anyone can
submit its attested message on Base Sepolia (`receiveMessage` on
`0xE737e5cEBEEBa77EFE34D4aa090756590b1CE275`, with the message and attestation from Iris or from the row).

The API's bridge job (`apps/api/src/jobs/bridge.ts`) picks up `minted` and `failed` rows, updates the
operation, records the mint in `chain_txs` and sends `bridge.minted` to the owner.

## Restarts

All state lives in the row (`status`, `attempts`, `updated_at`, Iris fields), so a restarted relayer
continues where the last one stopped, with the same backoff. A mint sent just before a restart shows up
as a used nonce and is recorded with the hash Iris reports.

## Gas

The relayer reads the gas account's balance at start and every 10 minutes, and logs a warning below
0.002 ETH. It cannot write events (its role reaches `bridge_transfers` only), so the warning is a log
line; alert on it in the log pipeline.

## Tests

Offline: `pnpm vitest run apps/relayer`. A fake Iris and a fake minter drive the loop over PGlite
(`src/relayer.test.ts`); `src/app.test.ts` wires the real minter and Iris client to a fake Base Sepolia
JSON-RPC and a fake Iris fetch, with the recorded testnet attestation of burn `af92872d…`.
