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
read `bridge_transfers` and update only `status, nonce, message, attestation, mint_tx, mint_txs_sent,
attempts, last_error, updated_at`. It cannot read users, wallets, policies, grants, tokens, operations
or events, and it cannot change the amount, the mint recipient, the domain or the burn hash (the API
writes those).

The relayer runs no migrations; the API does. Deploy the API first: before migration 0002 adds
`mint_txs_sent` every tick fails ("relayer tick failed") until it lands. A role created before 0002
also needs `grant update (mint_txs_sent) on bridge_transfers to pera_relayer;`. Without it each write
of a sent mint is logged as an error and the relayer keeps the hashes in memory only, as described
under Restarts.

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

1. When the row already holds an attested message that matches the burn: `usedNonces(nonce)` first, so
   an Iris outage cannot hide a mint that landed, then the status of the last `receiveMessage` sent for
   the row (`mint_txs_sent`, also one sent before a restart): while it is pending, no other copy goes out.
2. Iris `GET /v2/messages/27?transactionHash=<burn hash>`.
3. The attested message must be exactly the recorded burn: destination domain 6, the row's
   `mint_recipient` and amount, and pera's fixed values for the rest (source domain 27, Stellar
   TokenMessengerMinter, Base Sepolia TokenMessengerV2, USDC, zero destination caller, finality 2000,
   no hook data). More than one message in the burn transaction is refused too.
4. `usedNonces(nonce)` on MessageTransmitterV2: a used nonce is never sent again.
5. `receiveMessage(message, attestation)` from the gas account. Its hash is appended to
   `mint_txs_sent` as soon as the transaction is broadcast, before the receipt wait (up to 60 s).

The checks and the mint are `@pera/cctp` (`relayBurn`, `createBaseMinter`). This app schedules them and
writes the outcome:

| Outcome | Row |
| --- | --- |
| Minted (by this relayer, or the nonce was already used and the hash is known) | `minted` with `mint_tx`, plus `nonce`, `message`, `attestation` |
| Iris has not attested yet | attempt counted, `last_error` says why; tried again after the backoff |
| Mint sent, no receipt yet | noted, not counted as an attempt; the next try reads `usedNonces` and that transaction's status first, so it never mints twice and sends no copy while it is pending |
| Nonce used but no mint hash known yet | noted, not counted, never given up (the USDC has arrived); waits for Iris to report the hash |
| Mint reverted because the nonce was used meanwhile (`Nonce already used`) | as the row above: not a failure |
| Mint reverted otherwise, Iris or Base Sepolia unreachable | attempt counted; tried again after the backoff |
| Attested message is not the recorded burn | `failed` at once, nothing sent; what Iris attested is kept |
| Not a burn to Base Sepolia | `failed` at once |
| 60 attempts used up | `failed`, `last_error` says why; see below for when it is not |

`mint_tx` is a hash Iris reports or one whose receipt is a success, never a copy that reverted or is
still pending. Before giving up, the relayer reads `usedNonces` (when the nonce is known) and the
status of the last mint sent for the row, also one sent before a restart: a used nonce makes the row
minted (with a sent mint whose receipt is a success) or leaves it waiting for the hash, a pending mint
keeps it waiting, and a read that fails leaves it for the next tick. A mint stuck in the node's pool
therefore keeps the row burned until it lands or leaves the pool.

Backoff: the first 12 attempts follow the poll interval (one minute at 5 s), then the wait doubles up
to 10 minutes. Checks on a mint in flight or on a mint hash not reported yet stretch the wait the same
way without being attempts. With the defaults a transfer is given up after about 7 hours. A failed
transfer is still recoverable: the burn is final on Stellar and, because the destination caller is
zero, anyone can submit its attested message on Base Sepolia (`receiveMessage` on
`0xE737e5cEBEEBa77EFE34D4aa090756590b1CE275`, with the message and attestation from Iris or from the row).

The API's bridge job (`apps/api/src/jobs/bridge.ts`) picks up `minted` and `failed` rows, updates the
operation, records the mint in `chain_txs` and sends `bridge.minted` to the owner.

## Restarts

The state lives in the row (`status`, `attempts`, `updated_at`, the Iris fields and `mint_txs_sent`),
so a restarted relayer continues where the last one stopped, with the backoff of its attempts. Because
each `receiveMessage` hash is written as soon as it is broadcast, a crash during the receipt wait
keeps it. After a restart the relayer sends no copy while a mint from before the restart is pending,
keeps a row at its attempt limit burned while such a mint is pending, and records it as the mint once
its receipt is a success. A mint that already landed shows up as a used nonce too.

What a restart can still lose:

- A hash that is not in the row yet: its write failed (the process keeps it in memory and writes it
  again at the start of the next tick) or the process stopped between the broadcast and the write.
  Then a second copy may go out while the first is pending; the contract accepts only one, the copy
  reverts, and it is never recorded as the mint.
- The count of progress checks, which lives in memory only: after a restart a row with a mint in
  flight is checked at the short interval again.

The order of the hashes assumes one relayer process at a time; do not run two side by side, also not
during a deploy.

## Gas

The relayer reads the gas account's balance at start and every 10 minutes, and logs a warning below
0.002 ETH. It cannot write events (its role reaches `bridge_transfers` only), so the warning is a log
line; alert on it in the log pipeline.

## Tests

Offline: `pnpm vitest run apps/relayer`. A fake Iris and a fake minter (usedNonces, receiveMessage,
transaction status) drive the loop over PGlite (`src/relayer.test.ts`); `src/app.test.ts` wires the
real minter and Iris client to a fake Base Sepolia
JSON-RPC and a fake Iris fetch, with the recorded testnet attestation of burn `af92872d…`.
