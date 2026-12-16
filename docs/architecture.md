# Architecture

This document describes the code in this repository. Where it says "plan §n", it means a section of the implementation plan, which is kept outside this repository.

docs/threat-model.md covers keys, trust and limits.

## 1. Components

```
                         Assistant (any MCP client)
                           │  POST /mcp   Authorization: Bearer pat_…
                           │  (or pera-mcp over stdio, which forwards to the same /mcp)
                           ▼
 Dashboard origin    ┌──────────────────────────── apps/api (one instance) ─────────────────────────────┐
 (other repo) ──────►│ /mcp        stateless Streamable HTTP, per-token limits                            │
  Bearer Privy       │ /v1/*       dashboard REST + SSE (Privy identity token)                            │
  identity token     │ /v1/public/grants/:hash, /health   no authentication                               │
                     │                                                                                     │
                     │ operations → policy.evaluate ─ deny ─► recorded, returned                           │
                     │                     ├─ ask ──► approvals ─► dashboard ─► owner signs (Privy)        │
                     │                     └─ allow ► signing (raw_sign with pera's authorization key)     │
                     │ grants · events (SSE) · jobs: grants.expire, approvals.expire,                      │
                     │                               approvals.resolveUnknown, bridge.notify               │
                     └────┬───────────────┬────────────────────┬──────────────────────┬────────────────────┘
                          │               │                    │                      │
                          ▼               ▼                    ▼                      ▼
                     Postgres 16      Privy API            Stellar testnet       Soroswap API,
                     (PGlite for      wallets, signers,    RPC + Horizon         x402 resource servers,
                      local/tests)    raw_sign, JWKS                             Circle Iris (fees)
                          ▲
                          │ bridge_transfers: burned → minted | failed
                     apps/relayer ──► Circle Iris ──► Base Sepolia: MessageTransmitterV2.receiveMessage (gas key)

 Owner's browser ──► Privy (owner's key in the TEE): signRawHash, addSigners, removeSigners, export
 Emergency page (pera-acil, own origin, other repo) ──► Privy and Horizon only, never pera's API
 apps/resource-server: demo x402 merchant, GET /api/stellar/weather, paid in testnet USDC via a facilitator
```

| Process | Code | Talks to | Secrets it holds |
|---|---|---|---|
| API | `apps/api` | Postgres, Privy, Stellar RPC and Horizon, Soroswap, x402 resource servers (`pay`), Iris (bridge fee quotes), Friendbot | Privy app secret, pera's authorization key, database URL, Soroswap key |
| Relayer | `apps/relayer` | Postgres (`bridge_transfers` only), Iris, Base Sepolia RPC | Base Sepolia gas key, database URL |
| Resource server | `apps/resource-server` | x402 facilitator | none (the merchant is a plain address) |
| `pera-mcp` | `apps/mcp` (npm package) | the API's `/mcp` | the user's own `pat_` token, from the environment |
| Dashboard | other repository | API `/v1`, Privy | none (identity token in memory) |
| Emergency page | other repository (`pera-acil`) | Privy, Horizon | none |

The API must run as **one instance**. Several things live in its memory:

- per-account locks;
- the one-card-in-flight lock;
- signing sessions;
- the approval-status notifier;
- event ordering and SSE tickets;
- MCP rate limits.

Postgres advisory locks cover spend, pending-card counts, grants, policies, agent tokens and wallet markers.

### Startup and shutdown

`startApi` (`apps/api/src/index.ts`) runs these steps in order:

1. `createAppContext` builds the Privy gateway, which reads the Privy variables and test-signs with the authorization key.
2. It opens Postgres, or PGlite under `<repo>/data/pglite` when `DATABASE_URL` is unset, and runs `migrate()`.
3. `createServices` builds the services in the order events → grants → signing → approvals → operations.
4. `jobs.startup()` runs `grants.expire()`, then `approvals.reconcile()`.
5. `buildServer` and `listen`.
6. `jobs.start()` starts the timers.

If startup fails, the process exits. SIGTERM or SIGINT stops the jobs, then the server, then the database, with a 10 s timeout.

### HTTP server

- Fastify, with a 256 KiB body limit and `trustProxy`.
- CORS allows exactly `DASHBOARD_ORIGINS`, with no credentials, the headers `authorization` and `content-type`, and max-age 600.
- Every response carries `nosniff`, and `/v1` responses carry `no-store`.
- Any `/v1` request with a `pat_` token gets `403 pat_not_allowed`.
- Access logs carry method, path without query string, status and duration, but no headers.

## 2. Request path

An assistant's call to `sign`, `write`, `swap`, `bridge` or `pay` arrives at `POST /mcp` and goes through these steps.

1. **Origin and token**, before the body is parsed:
   - A request without `Origin` passes, since CLI clients send none.
   - A request whose `Origin` is not in `DASHBOARD_ORIGINS` gets `403 origin_not_allowed`.
   - The Bearer token must be `pat_…`. pera looks it up by SHA-256 and refuses it if revoked or expired, then updates `last_used_at`.
2. **Limits.** Per token: 30 `tools/call` messages per rolling 60 s, and 5 tool calls in flight (section 8).
3. **MCP.** The SDK parses the JSON-RPC and builds one `McpServer` for this request, bound to the caller.

   Arguments containing control characters are refused. Strings may contain tab, LF and CR, but no other C0 control character, no DEL and no C1 control character; keys and `client_request_id` may contain none.
4. **`services.operations.runTool`:**
   1. Load the owner's wallet, look up the tool, and parse the input with zod. Bad input returns `invalid_request` and nothing is recorded.
   2. Create the `operations` row with status `received`. This is idempotent per token and `client_request_id`: a replay returns the stored result.
   3. **Request phase.** `evaluate` checks the parsed input before any outbound request, for example `pay` URLs and hosts, or the bridge destination.
   4. **Resolve.** Read-only lookups, such as a Soroswap quote, an x402 `402` offer or a contract spec. Then the request check runs again.
   5. **Build step 0.** The unsigned transaction, authorization entry or message, with simulation and decoded effects.

      When the grant is active, pera also reads the `pera.grant` data entry uncached and the latest ledger. If a live grant's on-chain hash no longer matches its rules, the grant ends as `record_removed`.
   6. **Effects phase.** `evaluate` checks the decoded effects and returns **deny**, **ask** or **allow**.

| Verdict | What pera writes | What the assistant gets |
|---|---|---|
| **deny** | The `operations` row becomes `denied`, with `verdict`, `rule` and `result`.<br>No approval, no event, no spend reservation. | `status: "denied"`, `rule`, `reason`. Final for this request. |
| **ask** | pera builds an approval card and creates the `approvals` row (`pending`, expires in 30 min).<br>The operation becomes `pending_approval`, with mode `ask`.<br>Event `approval.requested`.<br>If the owner already has 10 open cards, the call is denied as `too_many_pending`. | `status: "pending_approval"`, `approval_id`, `approve_url` (`DASHBOARD_URL/approvals/<id>`), `expires_at`. The assistant then polls `approval_status`. |
| **allow** | `evaluateAndReserve` runs under the advisory lock `spend:<user>`. It re-reads the policy and grant inside the transaction and reserves the call's outflows.<br>The operation becomes `running`, with mode `auto`.<br>Each step runs under the in-process lock for the owner's account, in this order:<br>1. build;<br>2. re-evaluate and reserve with fresh chain state;<br>3. sign with `autoSigner`;<br>4. submit.<br>On success: event `operation.succeeded`. | `succeeded` (or `submitted` for a bridge whose mint is pending), `failed` or `unknown`, with `tx_hashes` and explorer links. |

### `autoSigner` (`apps/api/src/services/signing.ts`)

1. `checkSigningRequest` recomputes the hash for testnet.
2. `privy.getWallet`: the address must match, and pera's signer must be listed. If the signer is missing, the grant ends as `signer_missing` and the call becomes `signer_removed`.
3. `privy.rawSign`. This adds the gateway's own wallet preflight, an idempotency key `sha256(operationId:hash)`, and a request expiry of now + 30 s. A Privy signer rejection is treated like a missing signer.
4. The signature is checked against the owner's G address.

If `signer_removed` comes before any step landed, the operation is `denied`; after one landed, it is `failed`. A later step that the policy no longer allows, or whose build pera refuses (a swap route it will not sign), fails with `step_not_allowed` and the rule. The same refusal before anything of the call ran is a deny, as at the start: the pay guard refusing the payment's own 402 read (a redirect, a private address) is `denied` with `pay_url_blocked`. `tx_bad_seq` is retried at most twice.

### Ask, in the dashboard

1. **Open the card.** `GET /v1/approvals/:id`, then `POST /v1/approvals/:id/prepare`. The API:
   1. claims the card (`pending → preparing`);
   2. rebuilds the step: step 0 gets a fresh quote or offer, later steps rebuild from the stored intent;
   3. re-evaluates with no grant, so the result can only be ask or deny, and reserves the spend;
   4. returns one signing request, with its `hashHex`.
2. **Sign.** The browser calls Privy's `signRawHash` with the owner's key.
3. **Submit.** `POST /v1/approvals/:id/signatures` sends exactly one 64-byte signature, base64 or hex. The API checks it against the owner's G address over the parked hash, submits, and goes on to the next step or finishes. Event `approval.resolved`.

## 3. Approval state machine

Statuses are defined in `packages/db/src/repos/approvals.ts`.

- **Open:** `pending`, `preparing`, `awaiting_signature`, `submitting`.
- **Terminal:** `succeeded`, `failed`, `unknown`, `denied`, `rejected`, `expired`.

`transitionApproval` is a compare-and-set on the current status, optionally guarded by the signing hash. A pair that is not in the table throws `invalid_approval_transition`.

```
            ┌──────────── reject ───────────┐
            │      ┌───── expire ─────┐     │
            │      │                  ▼     ▼
  pending ──┴──────┴─► preparing ─► awaiting_signature ─► submitting ─► succeeded | failed | unknown
     ▲   claim          │   │            │   │                 │
     │                  │   └► denied    │   └► rejected        ├─► awaiting_signature (next step)
     │                  └────► failed    └────► expired         │
     └──── back to pending: value moved, deadline passed, restart, bad sequence, worse quote ┘
```

| From | To | Trigger |
|---|---|---|
| pending | preparing | `POST …/prepare` claims the card, under the in-process lock `approvals:<user>`. Refused if the card has expired, the call is already decided, or another card of this user is in flight. |
| pending | rejected | `POST …/reject` |
| pending | expired | The `approvals.expire` job, once `expires_at` has passed. |
| preparing | awaiting_signature | A signing session starts. Its deadline is min(now + 10 min, card validity − 60 s). |
| preparing | pending | One of:<br>- the rebuilt card moves more value or names a new recipient (new card, `approval.requested` again);<br>- a build, reservation or session error;<br>- idle for 2 min (`approvals.expire`);<br>- startup reconcile. |
| preparing | denied | Re-evaluation denies, and no earlier step reached the chain. Also the pay guard refusing the payment's own 402 read before anything is signed (`pay_url_blocked`). |
| preparing | failed | Re-evaluation denies a later step after an earlier step landed (`step_not_allowed`). |
| awaiting_signature | submitting | A signature that verifies over the parked hash. A step that needs no signature passes straight through. |
| awaiting_signature | pending | One of:<br>- the signature deadline passed (`approvals.expire`);<br>- the in-memory session is gone (`stale_card` on submit);<br>- startup reconcile;<br>- the session failed while starting. |
| awaiting_signature | rejected, expired | Reject, or `expires_at` passed. |
| awaiting_signature | preparing, failed | Allowed by the table; no code path uses them. |
| submitting | succeeded | Every step landed. For a bridge, the card is `succeeded` while the operation stays `submitted` until the mint. |
| submitting | failed | A step failed, or the next step is denied or its build refused (`step_not_allowed`, with the rule). Other build errors of the next step send the card back to `pending`. |
| submitting | unknown | The outcome cannot be known: no answer from the network, or an authorization or message signature reached the tool. |
| submitting | awaiting_signature | The next step of a multi-step call (bridge: approve, then burn) asks for its signature. |
| submitting | pending | One of:<br>- `tx_bad_seq`, so the step is rebuilt;<br>- the next step's quote is worse (new card);<br>- a step stopped before asking for a signature;<br>- reconcile found no recorded transaction;<br>- a reconciled step landed and the next step needs a fresh build. |

Limits:

- Card TTL: 30 min.
- Signing window: 10 min, minus a 60 s margin.
- At most 10 open cards per user, counted under the advisory lock `approvals:<user>`.
- One card per user in flight (`preparing`, `awaiting_signature`, `submitting`).
- `approval_status` waits at most 50 s per call.

## 4. Operations, spend and chain transactions

### Operations

Statuses (`operations.status`): `received`, `pending_approval`, `running`, `submitted`, `succeeded`, `failed`, `unknown`, `denied`, `rejected`, `expired`.

| From | To |
|---|---|
| received | `denied` (either evaluation phase), `pending_approval` (ask), `running` (allow), `failed` (any error after the row exists) |
| pending_approval | `succeeded`, `submitted` (bridge), `failed`, `unknown`, `denied` (re-evaluation at prepare, or the pay guard refusing the payment's own 402 read), `rejected`, `expired`. It stays `pending_approval` while the owner works through the card. |
| running | `succeeded`, `submitted` (bridge), `failed`, `unknown`, `denied` (`signer_removed`, or a refusal such as `pay_url_blocked`, before anything of the call ran) |
| submitted | `succeeded` when `bridge.notify` sees the mint. A failed mint leaves `submitted` and adds `mint: "failed"` to the result. |
| unknown | `succeeded`, `submitted` or `failed` when `approvals.resolveUnknown` finds the transaction or rules it out. An x402 payment has no transaction pera sent, so its settlement is searched for: the owner's transfer to the payee whose transaction carries the signed nonce, in the ledgers the authorization could land in. Found → `succeeded` with the settlement hash. None once the authorization's expiry ledger is 6 ledgers (30 s) behind → `failed` (`x402_not_settled`), spend released. It stays `unknown` while RPC cannot answer for that window (RPC down, or the window older than what RPC keeps), and when a restart or an unexpected error cut the paid request off after the signature, because the authorization was not kept then. An authorization entry or message stays `unknown`. |

At startup, `received` and `running` rows become `unknown` if a signature was handed out, `failed` (`interrupted`) if nothing was signed, or the outcome of a chain lookup.

### Spend ledger

`spend_ledger.state` is one of `reserved`, `settled`, `released` or `unknown`. The daily usage is the sum of `reserved`, `settled` and `unknown` rows with `created_at` in the last 24 h, per asset contract.

| Event | Spend |
|---|---|
| allow, or a card prepared on ask | `reserved`: the call's outflows, minus what the operation already holds |
| step succeeded | `settled`. It becomes `unknown` instead when the signed artefact went back unsubmitted (`sign` with `submit: false`, authorization entry, message), with `valid_until` set to its expiry. |
| outcome unknown | `unknown` until the transaction's `maxTime`. An x402 payment's spend has no `valid_until`: it stays `unknown` until the settlement lookup finds the payment (`settled`) or rules it out (`released`), else until it leaves the 24 h window. |
| failed on chain | the fee `settled`, the rest `released` |
| failed before the chain, rejected, expired, denied at prepare | `released` (a `tx_bad_seq` keeps the reservation for the retry) |
| `unknown` past `valid_until` | Depends on the case:<br>- no transaction to look up: `settled`, since the artefact may have been used;<br>- transaction landed: `settled`;<br>- failed on chain: fee `settled`, rest `released`;<br>- not found after `maxTime` + 30 s: `released`. |

### Chain transactions

`chain_txs` rows have:

- network `stellar:testnet` or `eip155:84532`;
- a `kind`;
- status `pending`, `submitted`, `succeeded`, `failed` or `unknown`.

`unique (network, hash)` makes a duplicate envelope behave like a bad sequence. pera writes a Stellar transaction as `pending` before the tool sees its signature, so after a crash the runner knows what might be on chain. Base Sepolia mints are written by `bridge.notify` with kind `mint`.

## 5. Grants

```
draft ──record──► recorded ──activate──► active
  │                  │                     │
  └──────────────────┴─────────────────────┴──► ended (expired | removed_by_owner | kill_switch |
                                                       signer_missing | record_removed | replaced | abandoned)
```

| Step | Route | Checks |
|---|---|---|
| create | `POST /v1/grants` | 1-30 days (default 7); seconds only with `GRANT_MIN_SECONDS`.<br>1-20 of the user's own agent tokens, neither revoked nor expired.<br>The rules come from the current policy, plus `signerId = PRIVY_SIGNER_ID`.<br>Returns the unsigned `manage_data("pera.grant", sha256(JCS(rules)))` transaction. |
| record | `POST /v1/grants/:id/record` | One at a time per user.<br>The transaction must be exactly that one, signed by the owner over its testnet hash.<br>pera looks the transaction up first, then submits.<br>The previous live grant ends as `replaced`. |
| activate | `POST /v1/grants/:id/activate` | The grant is recorded, not expired, and was recorded less than 1 h ago.<br>Privy shows the same address with pera's signer, otherwise `signer_not_added`.<br>`pera.grant` equals the rules hash, otherwise `record_mismatch`. |
| kill | `POST /v1/grants/:id/kill` | Ends the grant at once (`kill_switch`), before any network read.<br>Returns the owner's kill transaction: delete `pera.grant` if present, plus `bumpSequence` to `txSeq + 2^32`. |
| signer removed | `POST /v1/grants/:id/signer-removed` | Ends the grant (`removed_by_owner`) without asking Privy. |
| signer cleared | `POST /v1/grants/:id/signer-cleared` | Refused while a grant is in force.<br>Ends a live grant that is no longer in force, as `expired` or `record_removed`.<br>Returns the grant-clear transaction if `pera.grant` is still set. |

Expiry and other ends:

- A draft nobody records is `abandoned` after 24 h.
- A recorded grant nobody activates is `abandoned` after 1 h.
- `autoSigner` ends a grant as `signer_missing`.
- The operation pipeline ends a grant as `record_removed`.
- A unique partial index allows one `recorded` or `active` grant per user.
- `GET /v1/public/grants/:hash` serves the rules of non-draft grants, without authentication.

## 6. Jobs

`apps/api/src/jobs`. Each job runs on its own timer and never overlaps itself. Failures are logged, and the timers do not keep the process alive.

| Job | Interval | What it does |
|---|---|---|
| `grants.expire` | 30 s, and once at startup before `listen` | Ends grants that are due: `expired` at or past `expires_at`, or `abandoned` (above). Emits `grant.ended` for each. |
| `approvals.reconcile` | startup only, after `grants.expire`, before `listen` | Settles cards and operations a crash left open (sections 3 and 4). |
| `approvals.expire` | 15 s | Each pass does all of the following:<br>- cards past `expires_at` become `expired`: reservations released, the operation `expired`, `approval.resolved` emitted;<br>- cards past their signature deadline go back to `pending`;<br>- cards idle in `submitting` for 2 min are reconciled from the chain;<br>- cards idle in `preparing` for 2 min go back to `pending`. |
| `approvals.resolveUnknown` | 30 s | For `unknown` operations that have a transaction, it looks the transaction up once:<br>- landed or failed: the outcome is recorded;<br>- not found once `maxTime` + 30 s has passed: `failed` (`not_on_chain`) and the spend released.<br>For an `unknown` x402 payment it searches for the settlement with RPC `getEvents` and `getTransaction` (section 4):<br>- found: `succeeded` with the settlement hash, spend settled;<br>- none once the expiry ledger is 6 ledgers behind: `failed` (`x402_not_settled`), spend released;<br>- RPC cannot answer for the window: it waits, logged once per operation.<br>It also handles `unknown` spend past its `valid_until` (section 4). |
| `bridge.notify` | 5 s | Handles up to 50 bridge rows the relayer finished:<br>- records the mint in `chain_txs`;<br>- updates the operation's result;<br>- emits `bridge.minted` (`minted` or `failed`);<br>- sets `notified_at`. |

## 7. Relayer loop

`apps/relayer` is a separate process with its own environment. It needs the API's Postgres database; it cannot read PGlite.

- **Scheduling.** The loop starts each tick with `setTimeout` after the previous tick ends (`POLL_MS`, default 5 s). Every 10 min it checks the gas balance and logs a warning below 0.002 ETH.
- **Each tick** reads up to 500 `burned` rows, oldest first. Each row has its own backoff:
  - the first 12 attempts run at `POLL_MS`;
  - after that, the interval doubles up to 10 min;
  - after 60 attempts (about 7 h), the row is failed, but only if its mint cannot have landed.
- **`relayBurn`** (`packages/cctp`) runs these steps for each row:
  1. Iris `GET /v2/messages/27?transactionHash=<burn>`. If there is more than one message, the row fails. If the message is not yet `complete`, it waits.
  2. `checkMessage`: destination domain 6, the row's `mint_recipient` and amount, and pera's fixed sender, token, destination caller (zero) and finality (2000). A mismatch fails the row, and nothing is minted.
  3. `usedNonces`: if the nonce is already used, the row is minted (whoever sent it). It is recorded once the mint hash is known.
  4. Otherwise, `receiveMessage` on MessageTransmitterV2 `0xE737e5cEBEEBa77EFE34D4aa090756590b1CE275`. The relayer simulates, sends, and waits up to 60 s for a receipt.
- **State.** The relayer writes `status`, `nonce`, `message`, `attestation`, `mint_tx`, `mint_txs_sent`, `attempts`, `last_error` and `updated_at` back to the row. The API's `bridge.notify` job takes it from there.
- **Restarts.** The relayer resumes from the row. It adds each `receiveMessage` hash to `mint_txs_sent` as soon as the transaction is broadcast, before the receipt wait. After a restart it therefore sends no second copy while an earlier one is pending, does not fail a row while such a mint is pending, and records that mint once its receipt is a success. A failed write keeps the hash in memory, and the next tick writes it again. A hash is lost only if the process stops before its write succeeds; a second copy may then go out, and only one lands. The count of progress checks, which stretches the polling interval, is kept in memory only.
- **Iris rate.** At most 35 requests per second. A `429` blocks requests for 5 min.

How bridge rows get there: the `bridge` tool has two steps.

1. `approve` of USDC to the TokenMessengerMinter, expiring at latest + 120 ledgers. When it lands, the row opens as `approved_only`.
2. `deposit_for_burn` to domain 6 with the registered recipient. When it lands, the row becomes `burned`, with the recipient and domain taken from the decoded burn, and the event is `bridge.burned`.

The operation result is then `submitted`.

## 8. MCP

| Item | Behaviour |
|---|---|
| Transport | Streamable HTTP on `POST /mcp`, stateless.<br>`GET` and `DELETE /mcp` get `405` with `Allow: POST`.<br>Uses the SDK's web-standard handler (`createMcpHandler`, `@modelcontextprotocol/server` 2.5.0), with `legacy: "stateless"`.<br>Responses always stream as SSE, so the SDK's 15 s keep-alives hold long submits open. |
| Authentication | `Authorization: Bearer pat_…`, checked before the body is read.<br>The SDK receives the request without `authorization`, `cookie` or other credential headers.<br>The query string is never read. |
| Origin | No `Origin` header passes; otherwise it must be in `DASHBOARD_ORIGINS`. |
| Limits | Per token, in process memory:<br>- 30 `tools/call` messages per rolling 60 s;<br>- 5 tool calls in flight. A batch holds one slot per call.<br>Over a limit: `429 rate_limited` with `Retry-After`. More than 5 tool calls in one request: `400 batch_too_large`.<br>Body limit 256 KiB. |
| Tools | `sign`, `write`, `swap`, `bridge`, `pay` (marked destructive and not idempotent).<br>`approval_status` (read-only; waits up to 50 s, with progress notifications every 15 s).<br>`wallet` (read-only: balances, policy, grant, ask or auto mode for this token). |
| Results | The same JSON goes in `structuredContent` and in a text block.<br>`denied` and `failed` carry `isError`.<br>Errors are JSON-RPC bodies with `data.code`, or tool results with `error.code`. They never include stack traces. |
| `pera-mcp` | The stdio proxy for clients that only start local servers.<br>It reads `PERA_TOKEN` (`pat_…`) and `PERA_API_URL` (default `https://api.pera.sh`).<br>It accepts `https` only, or `http` on loopback, and no credentials, query or fragment in the URL.<br>It forwards to `/mcp`, holds no key and decides nothing. |

## 9. Dashboard API

All routes take the owner's Privy identity token unless marked public. The list is `DASHBOARD_ROUTES` in `apps/api/src/http/schemas.ts`, plus the event and MCP routes.

| Route | Purpose |
|---|---|
| `POST /v1/me/bootstrap` | Record the owner's Privy Stellar wallet: only owner, no additional signers. Idempotent. |
| `GET /v1/me` | Wallet, balances, Privy signer list (read live), wallets per chain, policy, grant, bridge destination. An outage blanks only its own section. |
| `POST /v1/wallet/fund` | Friendbot |
| `POST /v1/owner-tx/trustline`, `POST /v1/owner-tx/submit` | USDC trustline to sign. Relay of owner-signed trustline, grant-clear and kill transactions, in pera's shapes only. |
| `GET /v1/policy`, `PUT /v1/policy` | The policy in force. A new version, excluding `bridgeDestination`. |
| `POST /v1/bridge-destination`, `POST /v1/bridge-destination/confirm` | Issue the `pera:bridge-destination` message, then confirm it with the owner's SEP-53 signature. |
| `GET /v1/approvals`, `GET /v1/approvals/:id`, `POST /v1/approvals/:id/prepare`, `POST /v1/approvals/:id/signatures`, `POST /v1/approvals/:id/reject` | Approval cards (section 2) |
| `POST /v1/grants`, `POST /v1/grants/:id/{record,activate,kill,signer-removed,signer-cleared}`, `GET /v1/grants/current` | Grant lifecycle (section 5) |
| `GET /v1/public/grants/:hash` | Public. The rule JSON behind an on-chain grant hash. |
| `GET /v1/agent-tokens`, `POST /v1/agent-tokens`, `DELETE /v1/agent-tokens/:id` | List (never the hashes), create (the token is shown once; at most 50 active), revoke |
| `GET /v1/operations` | History of every tool call, deny included |
| `GET /v1/events`, `POST /v1/events/ticket`, `GET /v1/events/stream` | Event pages with opaque cursors. A one-use 30 s ticket, because `EventSource` cannot send headers. SSE with a 15 s heartbeat, at most 1000 replayed events, and readers more than 1 MiB behind are cut off. |
| `GET /health` | Public. `{ ok, network }` |
| `POST /mcp` | Agent tokens only (section 8) |

Event types:

- `approval.requested`, `approval.resolved`;
- `operation.succeeded`;
- `grant.recorded`, `grant.activated`, `grant.ended`;
- `bridge.burned`, `bridge.minted`;
- `wallet.funded`, `wallet.other_chain`.

A deny never produces an event.

## 10. Data model

`packages/db/migrations/0001_init.sql` (Postgres 16; the same SQL runs on PGlite). No column holds key material.

| Table | Key columns and constraints |
|---|---|
| `users` | `id`, `privy_user_id` (unique), `created_at` |
| `wallets` | `user_id` (primary key: one wallet per user), `address` (unique, `G…`), `privy_wallet_id` (unique) |
| `policies` | `(user_id, version)` primary key, `rules` jsonb. Versions only grow; with no row, the deployment default applies. |
| `bridge_destinations` | `id`, `user_id`, `evm_address` (`0x` + 40 lower-case hex), `message` (`like 'pera:%'`), `signature`, `confirmed_at`. Signature and confirmation are set together. |
| `grants` | `id`, `user_id`, `rules` jsonb, `rules_hash` (64 hex), `signer_id`, `expires_at`, `manage_data_tx`, `status` (draft, recorded, active, ended), `end_reason` (7 values), `recorded_at`, `activated_at`, `ended_at`.<br>Checks tie the status to its timestamps.<br>Partial unique index: one recorded or active grant per user. |
| `agent_tokens` | `id`, `user_id`, `name` (1-100), `token_hash` (unique SHA-256 hex), `expires_at`, `last_used_at`, `revoked_at` |
| `operations` | `id`, `user_id`, `token_id`, `client_request_id` (unique per token), `tool` (5 tools), `request`, `reason` (1-280), `verdict` (ask, allow, deny), `rule`, `mode` (ask, auto), `status` (10 values), `effects`, `result` |
| `approvals` | `id`, `user_id`, `operation_id` (unique), `status` (10 values), `step`, `card`, `signing`, `signature_deadline`, `expires_at`, `decided_at` |
| `chain_txs` | `id`, `user_id`, `operation_id`, `network` (`stellar:testnet`, `eip155:84532`), `hash`, `kind`, `status` (5 values); `unique (network, hash)` |
| `spend_ledger` | `id`, `user_id`, `operation_id`, `asset` (contract id), `amount_stroops` numeric(39,0), `state` (reserved, settled, released, unknown), `valid_until` |
| `bridge_transfers` | `operation_id` (primary key), `user_id`, `amount`, `mint_recipient` (bytes32 hex), `dest_domain`, `approve_tx`, `burn_tx`, `nonce`, `message`, `attestation`, `status` (approved_only, burned, minted, failed), `mint_tx`, `mint_txs_sent` (the `receiveMessage` hashes the relayer sent, oldest first; added by `0002_bridge_mint_txs_sent.sql`), `attempts`, `last_error`, `notified_at`.<br>Burned and later rows need the burn fields; a minted row needs `mint_tx`. |
| `events` | `id`, `user_id`, `ts`, `type`, `payload` |
| `settings` | `key`, `value`, `updated_at`. Small markers, for example which other-chain wallets were already reported. |

`packages/db/sql/relayer-role.sql` describes a restricted `pera_relayer` role:

- `SELECT` on `bridge_transfers`;
- `UPDATE` on the relayer's columns only.

`migrate()` does not apply it.

## 11. Environment variables

The API loads `<repo>/.env` without overriding variables already set, and skips the relayer's keys (`RELAYER_*` and `BASE_SEPOLIA_RPC_URL`), which the API does not use. The relayer and the resource server take only their own keys from it. Each process validates its variables with zod; error messages name the variables and never print their values.

**API** (`apps/api/src/env.ts`, plus `packages/privy/src/env.ts`)

| Variable | Default and rules |
|---|---|
| `NODE_ENV` | `development` (also `test`, `production`) |
| `HOST`, `PORT` | `0.0.0.0`, `3000` |
| `LOG_LEVEL` | the logger's default `info` |
| `DATABASE_URL` | `postgres://` or `postgresql://`. Unset means PGlite under `<repo>/data/pglite`, for local use only. |
| `PUBLIC_API_URL` | `http://localhost:3000`; `https` in production |
| `DASHBOARD_ORIGINS` | `http://localhost:5173`. Comma-separated origins, at least one; `https` in production. Used by CORS and the `/mcp` Origin check. |
| `DASHBOARD_URL` | the first dashboard origin; `https` in production. Base of `approve_url`. |
| `PRIVY_APP_ID`, `PRIVY_APP_SECRET`, `PRIVY_AUTHORIZATION_KEY`, `PRIVY_SIGNER_ID` | required. The authorization key is read only in `packages/privy`. |
| `PRIVY_JWT_VERIFICATION_KEY` | optional static key, used instead of Privy's JWKS |
| `SOROSWAP_API_KEY` | `sk_…`. Requires `SOROSWAP_ROUTER_ID` and `SOROSWAP_AGGREGATOR_ID`. Without it, `swap` uses classic path payments only. |
| `SOROSWAP_ROUTER_ID`, `SOROSWAP_AGGREGATOR_ID`, `SOROSWAP_USDC_ID` | contract ids |
| `DEMO_RESOURCE_URL`, `DEMO_CONTRACT_ID` | allowed by the default policy. The URL's host must be a DNS name; `https` in production. |
| `GRANT_MIN_SECONDS` | grants measured in seconds. Refused in production. |
| `ALLOW_HTTP_PAY` | plain `http` for the demo resource. Needs `DEMO_RESOURCE_URL`; refused in production. |
| `STELLAR_RPC_URL`, `STELLAR_HORIZON_URL` | override `https://soroban-testnet.stellar.org` and `https://horizon-testnet.stellar.org` |

**Relayer** (`apps/relayer/src/env.ts`). It takes only these keys from the environment and `.env`.

| Variable | Default and rules |
|---|---|
| `RELAYER_DATABASE_URL` or `DATABASE_URL` | one is required; `RELAYER_DATABASE_URL` wins |
| `RELAYER_EVM_PRIVATE_KEY` | required, `0x` + 64 hex. Deleted from `process.env` after reading. |
| `BASE_SEPOLIA_RPC_URL` | `https://sepolia.base.org` |
| `POLL_MS` | `5000` (500-60000) |
| `IRIS_URL` | `https://iris-api-sandbox.circle.com` |
| `LOG_LEVEL` | `info` |

**Resource server** (`apps/resource-server/src/env.ts`)

| Variable | Default and rules |
|---|---|
| `MERCHANT_STELLAR_ADDRESS` | required, `G…`, receives the payments |
| `X402_FACILITATOR_URL` | `https://www.x402.org/facilitator`; `https` in production |
| `RESOURCE_SERVER_PORT`, then `PORT` | `4021`. `PORT` counts only when set in the process environment. |
| `WEATHER_PRICE_USDC` | `0.001` (at most 7 decimals) |
| `NODE_ENV`, `HOST`, `LOG_LEVEL` | `development`, `0.0.0.0`, `info` |

**`pera-mcp`**: `PERA_TOKEN` (required, `pat_…`) and `PERA_API_URL` (default `https://api.pera.sh`).

**Dashboard** (other repository; listed in `.env.example`): `VITE_API_URL`, `VITE_PRIVY_APP_ID`, `VITE_PRIVY_SIGNER_ID`.

**CI**: `TEST_DATABASE_URL` enables the `*.pg.test.ts` files against a real Postgres.

## 12. Packages

| Package | What it does |
|---|---|
| `packages/core` | Constants: testnet passphrase and endpoints, USDC, CCTP domains and contracts, Base Sepolia, x402. Also types, amounts, env loading and validation, the pino logger with redaction, the in-process per-key lock, errors and explorer links. Browser-safe subpaths. |
| `packages/db` | Postgres 16 / PGlite client, numbered SQL migrations, advisory locks and one repository per table. Owns the approval transition table and the spend ledger. |
| `packages/policy` | Policy and grant-rule schemas, the RFC 8785 JCS hash, `evaluate()` (ask, allow or deny), the rule table and the limits. Pure, with no I/O; the dashboard uses it too. |
| `packages/privy` | The Privy gateway: identity-token verification, wallet and signer reads, and `raw_sign` with pera's authorization key, the only place that key is read. Also error mapping and log scrubbing. |
| `packages/stellar` | Build, simulate, assemble and submit on testnet; the effects decoder; signature helpers; SEP-53; owner transactions (trustline, grant record, grant clear, kill) and `inspectOwnerTx`. `./pure` is browser-safe. |
| `packages/swap` | Soroswap aggregator API client and XDR validator, with a classic path-payment fallback |
| `packages/x402` | x402 on Stellar testnet: `402` parsing, offer selection, the SSRF-guarded fetch, and signer adapters that check the one payment authorization |
| `packages/cctp` | CCTP V2 from Stellar testnet to Base Sepolia: unsigned approve and burn transactions, the Iris client, message checks, and the Base Sepolia mint |
| `apps/api` | Fastify server: dashboard REST, SSE, `/mcp`, the services (operations, approvals, grants, signing, events), the five tools and the jobs. `@pera/api/testing` is the offline test kit. |
| `apps/relayer` | The Base Sepolia mint loop. Its only secret is the gas key. |
| `apps/resource-server` | x402 demo resource on testnet. Holds no key and signs nothing. |
| `apps/mcp` | `pera-mcp`, the stdio proxy to `/mcp` |
| `scripts` | `check-no-custody.ts` (`pnpm check:custody`, run in CI), `spike-privy-signer.ts` (the Day-1 gate, docs/gate-day1.md), and fixtures and helper scripts |
