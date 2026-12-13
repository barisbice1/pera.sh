# pera

An ask-first AI agent wallet on Stellar testnet.

- Every user gets a Privy embedded Stellar wallet that only they can sign for. pera keeps no Stellar key.
- Five MCP tools (`sign`, `write`, `swap`, `bridge`, `pay`) pass the owner's policy on every call. The policy answers `ask`, `allow` or `deny`.
- By default nothing runs without the owner: the best an assistant gets is `ask`, and the owner signs in the dashboard.
- `allow` exists only inside an auto grant: the owner signs the rule set's hash on chain (`pera.grant`) and adds pera's Privy authorization key as a signer for at most 30 days. One tap removes it.

Testnet only. This repository is the follow-on to the Rise In x Stellar hackathon build (`feyyazcigim/pera-wallet`).

## Layout

| Path | What |
|---|---|
| `packages/core` | testnet constants, shared types, amounts, config, logging |
| `packages/policy` | policy schema, canonical grant hash, `evaluate()` (pure; also used by the dashboard) |
| `packages/stellar` | build, simulate, submit; effects decoder; signature helpers; owner transactions |
| `packages/db` | Postgres 16 / PGlite, migrations, repositories |
| `packages/privy` | identity tokens, wallet and signer reads, `raw_sign` with pera's authorization key |
| `packages/x402` | x402 on Stellar: offers, SSRF-guarded fetch, signer adapters |
| `packages/swap` | Soroswap API client and validator, classic path payment fallback |
| `packages/cctp` | CCTP V2 Stellar testnet → Base Sepolia |
| `apps/api` | dashboard REST, `/mcp`, SSE, jobs |
| `apps/relayer` | Base Sepolia mint worker (gas key only) |
| `apps/mcp` | stdio MCP package for npm |
| `apps/resource-server` | x402 demo resource |
| `tests/cannot-do` | what the agent cannot do: the test report suite |

## Development

```sh
pnpm install
pnpm typecheck
pnpm test            # offline suite
pnpm check:custody   # no Stellar key handling outside tests and spikes
pnpm test:live       # Stellar testnet / Base Sepolia / Privy CI app
```

Node 22.19+ and pnpm 10.28. Without `DATABASE_URL` the API uses an embedded PGlite database under `data/`.
