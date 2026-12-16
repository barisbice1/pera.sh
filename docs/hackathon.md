# The hackathon code

pera.sh started from an empty repository. The Rise In x Stellar hackathon build is `github.com/feyyazcigim/pera-wallet`, last commit `09cf7f73`. Key-free modules were adapted from that commit. Nothing that held, loaded or derived a key was ported: passkey and smart account, treasury and float, anchor and vault, the app-controlled EVM wallet. SOW §6.1 asks for "Commits removing the key-holding code" as D1 evidence, and Week 1 for "Delete the passkey, smart-account, treasury, float, anchor, vault and app-controlled EVM wallet code". Because pera.sh holds none of that code, the deletion is done in the hackathon repository (plan G4).

Status on 2026-12-16: the ports below are in this repository. The deletion in `feyyazcigim/pera-wallet` and the deletion of the hackathon deploy have not happened. They wait for the owner's go-ahead; the commit link, the grep output and the sponsor `accountMerge` hash are pending.

The hackathon paths on this page are as the port headers and the plan give them. They were not checked against `09cf7f73` here: there is no clone of `pera-wallet` in this workspace.

## Ported

Every ported file names its source in a header comment, `// Adapted from pera-wallet@09cf7f73:<source path>` (line 1, or line 2 after a shebang), and most add a note on what was kept, removed or changed. The list comes from:

```sh
git grep -n "Adapted from pera-wallet@09cf7f73:" -- . ':!docs'
```

On 2026-12-16 that finds 44 files. The 27 package files came in one commit, `b34a8dc` "port: key-free modules from pera-wallet@09cf7f73", whose message says: "Dropped on the way: sponsor and float accounts, smart-account, anchor and DeFindex constants, every Keypair.fromSecret path, encrypted secrets." The 17 app files got their headers in the commits that built those apps (`6429cbc`, `39b5c30`, `643f9ee`, `1be3e0d`, `b1b1dae`), not in `port:` commits.

The plan also lists ports of the hackathon's `scripts/mcp-smoke.ts`, `scripts/pay-smoke.ts`, `scripts/bridge-resume.ts` and `scripts/gen-openapi.ts`, and of five dashboard files (`Agents.tsx`, `ui.tsx`, `toast.tsx`, `store.tsx`, `app/api.ts`). On 2026-12-16 no script in this repository carries the header, and the dashboard is not in this repository. A file that gets the header later belongs in the tables below.

Target ← source at `09cf7f73`; the third column restates the file's header.

### apps/api

| Target | Source | Kept, removed, changed |
|---|---|---|
| `apps/api/src/connect.ts` | `apps/api/src/mcp/hermes.ts`; also the connectKit helper of `apps/dashboard/src/app/api.ts` | Kept: the Hermes config snippet with an environment reference and its timeouts, the env line, the Claude Code HTTP command, the stdio server entry. Changed: `PERA_AGENT_TOKEN` → `PERA_TOKEN`; `@pera/mcp` → `MCP_NPM_PACKAGE` pinned to `MCP_NPM_VERSION`; server name `pera`; user scope; a stdio command; no tool include list, skill link or deep link (the deep link carried the token); shell arguments quoted; the texts are built only here. |
| `apps/api/src/http/auth.ts` | `apps/api/src/auth.ts` | Removed: passkey sessions, scopes, `API_BEARER_TOKEN`, `/admin`, `?token=`. `/v1/*` takes the owner's Privy identity token, `/mcp` a `pat_` token. |
| `apps/api/src/http/errors.ts` | `apps/api/src/errors.ts` | Removed: the smart-account, paywall and rule-violation error classes. Every expected failure is a `PeraError` with a stable code, mapped to an HTTP status. |
| `apps/api/src/http/schemas.ts` | `apps/api/src/schemas.ts` | Kept: one module of zod request schemas and the list the OpenAPI generator walks. Removed: every passkey, treasury, anchor and scope schema. The bodies are the plan 6.1 surface and strict. |
| `apps/api/src/index.ts` | `apps/api/src/index.ts` | Removed: the autopilot loop. Changed: the jobs' startup pass runs before the server listens; signals shut down jobs, server and database in order; nothing runs on import. |
| `apps/api/src/mcp/route.ts` | `apps/api/src/mcp/route.ts` | Kept: stateless Streamable HTTP on `POST /mcp`, 405 with `Allow: POST` for `GET` and `DELETE`, requests without `Origin` pass. Changed: the allowed origins are exactly `DASHBOARD_ORIGINS` (no localhost rule); the `pat_` check runs before the body is read; per-token limits; the SDK v2 web-standard handler. |
| `apps/api/src/mcp/server.ts` | `apps/api/src/mcp/server.ts` | Kept: one `McpServer` per request, bound to the caller; the result's JSON repeated in a text block, because some clients (Hermes) hand the model only the text. Changed: the five policy tools come from the registry and run through the operation pipeline; the only other tools are `approval_status` and `wallet`; results are `ToolResult` (plan 5.8); every error is an `isError` result without a stack. |
| `apps/api/src/routes/agent-tokens.ts` | `apps/api/src/routes/tokens.ts` | Kept: mint (201, the token shown once), list and revoke, scoped to the signed-in owner, 90-day default lifetime. Removed: scopes. Added: the connection commands. |
| `apps/api/src/routes/approvals.ts` | `apps/api/src/routes/approvals.ts` | Kept: list, get, approve and reject, scoped to the signed-in user. Changed: approval is prepare plus owner signatures; the logic lives in the approvals service. |
| `apps/api/src/routes/events.ts` | `apps/api/src/routes/events.ts` and `apps/api/src/sse.ts` | Changed: a one-use 30 s ticket instead of a token in the query string; resume from a cursor instead of replaying the last 20 events; CORS only for `DASHBOARD_ORIGINS`; the stream ends on shutdown and for readers that stop reading. Removed: `/admin`. |
| `apps/api/src/routes/me.ts` | `apps/api/src/routes/me.ts` | Kept: `GET /v1/me` as one wallet view. Removed: smart account, treasury, float, passkey and EVM wallet. The wallet is the owner's Privy Stellar wallet, recorded by `POST /v1/me/bootstrap`. |
| `apps/api/src/server.ts` | `apps/api/src/app.ts` | Changed: the context is injected (no global env, migration or vault provisioning); CORS only for `DASHBOARD_ORIGINS`, without credentials; request logs carry no header or query string. Removed: the passkey, anchor, yield and `/admin` routes. |

### apps/mcp

| Target | Source | Kept, removed, changed |
|---|---|---|
| `apps/mcp/src/index.ts` | `apps/mcp-shim/src/index.ts` | Kept: the token from the environment, logs on stderr, exit code 2 without a token. Changed: `PERA_TOKEN` and `PERA_API_URL`; the proxy lives in `./proxy`. |
| `apps/mcp/src/proxy.ts` | `apps/mcp-shim/src/index.ts` | Kept: a stdio MCP server that forwards `tools/list` and `tools/call` with the token as bearer and holds no keys and no policy. Changed: SDK v2; a call is sent again only if it just reads or surely never left; one connection for concurrent calls; pera's errors pass through; progress is forwarded; every call has a time limit. |

### apps/resource-server

| Target | Source | Kept, removed, changed |
|---|---|---|
| `apps/resource-server/src/app.ts` | `apps/resource-server/src/index.ts` | Kept: the `@x402/express` paywall over `ExactStellarScheme`, the weather route, `/health`. Removed: the Base Sepolia routes and the EVM scheme, the app-owned Privy wallet, the derived-key and sponsor fallbacks for the merchant, the second facilitator. Changed: an explicit USDC SAC price (default 0.001 USDC), `maxTimeoutSeconds` 300, injectable facilitator and upstream. |
| `apps/resource-server/src/merchant.ts` | `apps/resource-server/src/index.ts` | The boot-time trustline check. |
| `apps/resource-server/src/weather.ts` | `apps/resource-server/src/weather.ts` | Changed: injectable fetch, a schema-checked upstream response, `PeraError` instead of a bare `Error`. |

### packages/cctp

| Target | Source | Kept, removed, changed |
|---|---|---|
| `packages/cctp/src/burn.ts` | `packages/cctp/src/stellar.ts` | Only the `approve` and `deposit_for_burn` argument lists, as unsigned call specs. Building, simulating, signing and submitting belong to `@pera/stellar` and the owner's Privy wallet. |
| `packages/cctp/src/bytes32.ts` | `packages/cctp/src/stellar.ts` | Only `evmAddressToBytes32`, now checksum-aware. The keyed `approveAndBurn` is not ported. |
| `packages/cctp/src/evm.ts` | `packages/cctp/src/evm.ts` | Kept: the MessageTransmitterV2 ABI and the "Nonce already used" handling. Removed: the Privy app wallet and gas sponsorship; the relayer's own gas account submits the mint. |
| `packages/cctp/src/fees.ts` | `packages/cctp/src/fees.ts` | The Iris lookup moved to `iris.ts` and no longer assumes 0 bps when Iris fails; the fee math is exact to 1/1000 bps. |
| `packages/cctp/src/iris.ts` | `packages/cctp/src/iris.ts` | Single requests instead of a built-in polling loop; the fees endpoint, a process-wide rate limiter, timeouts, response validation, stable error codes. |
| `packages/cctp/src/relay.ts` | `packages/cctp/src/pending.ts` | The resume logic without the JSON file or the user's Privy wallet: one idempotent step per burn, run by the relayer on each `bridge_transfers` row. |

### packages/core

| Target | Source | Kept, removed, changed |
|---|---|---|
| `packages/core/src/amount.ts` | `packages/core/src/amount.ts` | Removed: `usdcToKitNumber` (only the smart account used it). Added: generic stroop helpers. |
| `packages/core/src/amount.test.ts` | `packages/core/src/amount.test.ts` | No change noted in the header. |
| `packages/core/src/config.ts` | `packages/core/src/config.ts` | The app-wide env schema with secrets moved to each app; this module only loads and validates. |
| `packages/core/src/constants.ts` | `packages/core/src/constants.ts` | Removed: the TR anchor, the OpenZeppelin smart account, DefIndex and the CCTP forwarder. |
| `packages/core/src/explorer.ts` | `packages/core/src/explorer.ts` | No change noted in the header. |
| `packages/core/src/lock.ts` | `packages/core/src/lock.ts` | Changed: entries are removed once their queue drains. |
| `packages/core/src/logger.ts` | `packages/core/src/logger.ts` | No change noted in the header. |
| `packages/core/src/scval.ts` | `packages/core/src/scval.ts` | No change noted in the header. |

### packages/db

| Target | Source | Kept, removed, changed |
|---|---|---|
| `packages/db/src/client.ts` | `packages/db/src/client.ts` | Changed: transactions (`Tx`), `exec()` for migration scripts, an explicit `openDb()` with in-memory PGlite, a lock on persistent PGlite directories, identical jsonb parameter handling in both drivers. |
| `packages/db/src/repos/agent-tokens.ts` | `packages/db/src/repos.ts` | The agent-token part. Removed: scopes. Changed: lookup and the `last_used_at` update are separate calls; every id lookup is scoped by user. |
| `packages/db/src/repos/events.ts` | `packages/db/src/repos.ts` | The events part. Changed: the amount, network and tx columns are folded into a jsonb payload; every event belongs to a user; chronological listing with an optional `since`. |
| `packages/db/src/repos/settings.ts` | `packages/db/src/repos.ts` | The settings part. Changed: `updated_at` comes from the caller's clock. |

### packages/privy

| Target | Source | Kept, removed, changed |
|---|---|---|
| `packages/privy/src/env.ts` | `packages/evm/src/privy.ts` | Kept: the "is Privy configured" check and a lazily created shared client. Removed: app-controlled EVM wallets, EVM signing, gas sponsorship, the reach into the SDK's private API client. |

### packages/stellar

| Target | Source | Kept, removed, changed |
|---|---|---|
| `packages/stellar/src/net/account.ts` | `packages/core/src/stellar.ts` | Changed: accounts are read with `getLedgerEntries`, because `getAccount` reports every failure as "Account not found"; the latest ledger comes from `getHealth`. |
| `packages/stellar/src/net/balances.ts` | `packages/core/src/stellar.ts` | Kept: `getBalances`. Changed: every trustline is listed, amounts are stroop strings, SEP-41 balances come from a read-only `balance(id)` simulation. |
| `packages/stellar/src/net/clients.ts` | `packages/core/src/stellar.ts` | Changed: injectable endpoints, servers and fetch; RPC requests time out. |
| `packages/stellar/src/net/simulate.ts` | `packages/core/src/stellar.ts` | Removed: signing. Changed: simulation failures are `PeraError`s with the decoded contract error code; a non-throwing variant feeds the effects decoder. |
| `packages/stellar/src/net/submit.ts` | `packages/core/src/stellar.ts` | Kept: `waitForTx` and the result description. Changed: only signed envelopes are submitted; outcomes are a status instead of exceptions; a timeout is "unknown", never "failed". |

### packages/x402

| Target | Source | Kept, removed, changed |
|---|---|---|
| `packages/x402/src/parse.ts` | `packages/x402-router/src/parse.ts` | Changed: Stellar testnet only; a schema-checked `PAYMENT-REQUIRED`; offer selection against the policy's rule 1 (exact, `stellar:testnet`, the USDC SAC, `maxTimeoutSeconds` at most 300). |
| `packages/x402/src/parse.test.ts` | `packages/x402-router/src/parse.test.ts` | No change noted in the header. |
| `packages/x402/src/quote.ts` | `packages/x402-router/src/payFor.ts` | Kept: `quoteFor` and `PaywallError`. Changed: the guarded fetch only, testnet offers only, `PeraError` codes, a bounded untrusted body. Moved out: funding, bridging and paying. |

## Not ported

By SOW item. "Plan G4" marks the paths the plan maps to the item; the planned deletion commit's message is to use the same map. "By name" entries come from the plan's list of what is not ported (section 4) and are placed here by what their names say; the plan itself does not place them.

### Passkey and smart account

- Plan G4: `packages/passkey`, `packages/smart-account`, `apps/dashboard/src/app/kit.ts`, `apps/dashboard/src/app/Onboard.tsx`.
- By name: the table `passkeys`.

### Treasury and float

- Plan G4: `packages/db/src/crypto.ts`, `packages/db/src/repos.ts`, `packages/core/src/stellar.ts`, `packages/x402-router/src/ensureFloat.ts`, `packages/x402-router/src/client.ts`, `packages/x402-router/src/payFor.ts`, `packages/cctp/src/bridge.ts`, `packages/cctp/src/stellar.ts`. Only key-free parts of four of these were ported (see above): the agent-token, events and settings parts of `repos.ts`, the read, simulate and submit helpers of `core/src/stellar.ts`, `quoteFor` from `payFor.ts`, and the argument lists and `evmAddressToBytes32` from `cctp/src/stellar.ts`. The keyed functions `bridgeToBase` and `approveAndBurn` were not.
- By name: the table `stellar_wallets` (with its `treasury_secret_enc` and `agent_secret_enc` columns).

### Anchor and vault

- Plan G4: `packages/anchor`, `packages/yield`, `apps/api/src/vault.ts`.
- By name: `apps/api/src/routes/anchor.ts`, `apps/api/src/routes/yield.ts`.

### App-controlled EVM wallet

- Plan G4: `packages/evm`, `packages/cctp/src/evm.ts`, `packages/cctp/src/pending.ts`, `apps/resource-server`. Ported without the wallet: from `packages/evm/src/privy.ts` (the plan keeps only `getPrivy` from `packages/evm`), the "is Privy configured" check and the lazily created client; the MessageTransmitterV2 ABI and nonce handling from `cctp/src/evm.ts`; the resume logic from `cctp/src/pending.ts`; the resource server without its Privy wallet, key fallbacks and Base routes.
- By name: the table `evm_wallets` (with its `secret_enc` column).

### Not placed under one item

The plan lists these as not ported without tying them to one SOW item:

- `apps/agent`, `apps/web`, and `apps/dashboard` except the five files named above.
- `apps/api/src/provisioning.ts`, `apps/api/src/autopilot.ts`, `apps/api/src/context.ts`, `apps/api/src/routes/auth.ts`, `apps/api/src/routes/agent.ts`, `apps/api/src/services/funding.ts`.
- `packages/core/src/context.ts`.
- `scripts/keys.ts`, `scripts/bootstrap.ts`, `scripts/deploy-weekly-policy.ts`.
- The secret key lines of `.env.example`.
- The tables `auth_challenges` and `deposit_orders`.

## Deletion in feyyazcigim/pera-wallet

Not done. It waits for the owner's go-ahead; nothing in this section has been run. Planned for Day 7 (plan 9).

1. Tag `hackathon-final` at `09cf7f73`, so the code stays reachable at the tag. The ports above were made from that commit.

   ```sh
   git tag hackathon-final 09cf7f73
   git push origin hackathon-final
   ```

2. One commit that deletes every file except `README.md`, `LICENSE` and `docs/`: the apps, packages, scripts and integrations, the root package and deploy files, `.env.example` and `openapi.yaml`. Its message maps each SOW item to the deleted paths, as in [Not ported](#not-ported).
3. After that commit, this must print nothing at the repository root:

   ```sh
   git grep -nE 'fromSecret|_SECRET|secret_enc|encryptSecret|agentSecret|sponsorSecret|ensureFloat|ensureAppWallet|webauthn|smart-account-kit' -- . ':!README.md' ':!docs'
   ```

4. The README and the repository's homepage field point to pera.sh; then the repository is archived.

| Record | Value |
|---|---|
| Tag `hackathon-final` | pending |
| Deletion commit link | pending |
| Output of the grep above | pending (it must be empty) |
| README and homepage point to pera.sh, repository archived | pending |

## Deploy deletion

Not done. It waits for the owner's go-ahead. On 2026-12-07 the hackathon demo was still live: `perastellar.xyz` and `api.perastellar.xyz` answered 200. The deploy is deleted, not stopped:

- in Dokploy: the api and resource-server apps, the Hermes app if there is one, the Postgres service, its volumes and its backups;
- the sponsor account, closed with `accountMerge`;
- the hackathon Privy app and its app wallet. How an app is deleted in Privy is not verified.

The plan's evidence check (`scripts/evidence-verify.ts`, plan 9) is to confirm afterwards that the hackathon hosts no longer answer.

| Record | Value |
|---|---|
| Dokploy apps, Postgres service, volumes and backups deleted | pending |
| Sponsor account `accountMerge` transaction hash | pending |
| Privy app and app wallet deleted | pending |

## What keeps it out of pera.sh

`pnpm check:custody` (`scripts/check-no-custody.ts`) runs in CI on pushes to `main` and `backend` and on pull requests. Among its rules:

- outside test files and `scripts/spike-*`: `Keypair.random`, `Keypair.fromSecret`, `Keypair.fromRawEd25519Seed`, and any Stellar secret seed literal;
- everywhere, tests included: an upper-case name with STELLAR, SPONSOR, TREASURY, AGENT, OWNER, FLOAT or MASTER followed by SECRET, SEED or PRIVATE;
- everywhere, tests included (rule `hackathon-custody`): `ensureFloat`, `ensureAppWallet`, `secret_enc`, `encryptSecret`, `decryptSecret`, `agentSecret`, `sponsorSecret`, `treasurySecret`, `smart-account-kit`, `webauthn`;
- in `packages/db/migrations/*.sql`: any column name with secret, private or seed, or ending in `_enc`.

It scans tracked and untracked code and config files (`.ts`, `.tsx`, `.js`, `.mjs`, `.cjs`, `.sql`, `.json`, `.yml`, `.yaml`, `.toml`), not Markdown, so this page can name them.
