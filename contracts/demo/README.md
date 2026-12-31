# Demo contract

The Soroban contract pera's `write` tool calls in demos and in the evidence (plan 5.4). Once its id is in the API's `DEMO_CONTRACT_ID`, it is the only entry of the default policy's write allowlist.

| Function | Arguments | What it does | Event (topics → data) | Returns |
|---|---|---|---|---|
| `ping` | `note: String` | Moves nothing and needs no authorization. | `["ping"]` → `note` | `note` |
| `tip` | `from: Address`, `amount: i128` | Moves `amount` USDC from `from` to the contract (7 decimals: `5000000` is 0.5 USDC). `from` authorizes the call. | `["tip", from]` → `amount` | nothing |
| `__constructor` | `usdc: Address` | Stores the USDC Stellar Asset Contract (SAC) once, at deploy. Nobody can call it afterwards, and pera's `write` never lists `__` functions. | | |

Errors reach pera as `tip on C… would fail with contract error #N`:

| # | Name | When |
|---|---|---|
| 1 | `InvalidAmount` | `tip` with an amount of zero or less |

Any other number comes from the USDC SAC that `tip` calls, for example when `from` has no USDC trustline or too little USDC.

There is no admin and no way to move tips out of the contract. It only ever holds testnet USDC, and the write allowlist exposes nothing beyond these two functions.

How it fits pera:

- Argument names and types are the ones the API and its tests use (`apps/api/src/tools/write.test.ts`). pera converts the assistant's named JSON arguments with the contract's own spec, read from the chain.
- `tip` asks `from` for one authorization tree: `tip(from, amount)` with `USDC.transfer(from, contract, amount)` inside it. The root call is on the write allowlist, the inner call is the SAC of an asset with a cap, and the only creditor is the contract itself. Under an auto grant with `write` on auto, a tip within the caps can get `allow`; without a grant the best answer is `ask` (`no_grant`).
- The events are named `ping` and `tip`, never `transfer`, `mint`, `burn`, `clawback` or `approve`. pera's effects decoder reads those names as token events, and one that fits neither token shape makes the effects undecodable, so no `allow`.

## Status

Compiled, tested (5 of 5) and deployed to testnet on 1 January 2027.

| | |
|---|---|
| Contract | [`CDYL5RROOS6CFAKC5KXVPX73RHQ2IGKQQFBGL6BJQPMTDQDLWXVBX5PJ`](https://stellar.expert/explorer/testnet/contract/CDYL5RROOS6CFAKC5KXVPX73RHQ2IGKQQFBGL6BJQPMTDQDLWXVBX5PJ) |
| Deploy | [`92b6fbcf…c4b68d`](https://stellar.expert/explorer/testnet/tx/92b6fbcf2e50f946c779f4e7ca621188b91f3e704107a4fbc0241c9a32c4b68d) |
| Wasm hash | `3b5c6dc44bb3c3f7ff1e3d0054711f95f320b1ba61b22cd77a6f8704e811ade8` |
| Built with | stellar-cli 30.0.1, Rust 1.101, soroban-sdk 22 |

- `Cargo.toml` asks for soroban-sdk `22.0.0`, which Cargo resolves to the newest 22.x. soroban-sdk 23 and later deprecate `events().publish` in favour of `#[contractevent]`; that is a warning, not an error.
- `Cargo.lock` holds ed25519-dalek at 2.2.0. The test host of soroban-sdk 22 accepts 3.0 by its version range but does not compile with it, so a plain `cargo update` breaks `make test`. The Wasm does not contain it.
- Rust 1.84 or later with the `wasm32v1-none` target, and stellar-cli 22 or later for constructor arguments on deploy.

```sh
rustup target add wasm32v1-none
brew install stellar-cli        # or: cargo install --locked stellar-cli
```

## Test

```sh
cd contracts/demo
cargo test                      # or: make test
```

The tests use soroban-sdk's test environment with a local USDC SAC:

- `ping` returns the note, publishes the `ping` event, asks for no authorization and moves nothing.
- `tip` moves 0.5 USDC from the owner to the contract, publishes the `tip` event and asks the owner for exactly the tree pera's write tests simulate: `tip` with the USDC `transfer` inside it.
- `tip` refuses 0, -1 and `i128::MIN` with error #1 and moves nothing; the host error text carries `Error(Contract, #1)`, which is what pera decodes.
- `tip` fails when the owner's authorization is missing.

soroban-sdk writes ledger snapshots to `test_snapshots/` on every run; `.gitignore` keeps them out of the repo.

## Build

```sh
stellar contract build          # or: make build
```

The Wasm lands at `target/wasm32v1-none/release/pera_demo.wasm`. A toolchain that builds for `wasm32-unknown-unknown` (Rust 1.81 and older) writes `target/wasm32-unknown-unknown/release/pera_demo.wasm` instead; the CLI prints the path. Commit the `Cargo.lock` the first build writes, so the deployed Wasm can be rebuilt from the same dependencies.

## Deploy to testnet

The deployer key stays on the developer's machine: never in this repo, on a server, in CI or in an env file (plan 5.4). pera does not need it. The API only needs the contract id, and the contract has no admin function the key could call later.

Run these, like every command in this README, from `contracts/demo`:

```sh
stellar keys generate pera-demo-deployer
stellar keys fund pera-demo-deployer --network testnet
```

Where stellar-cli writes the key depends on its version (read in its source and release notes; not run here):

- 22.x and 23.0.0 write it to a local config folder unless `--global` is passed: the nearest `.stellar/` or `.soroban/` in the current directory or one of its parents, else a new `.stellar/` in the current directory.
- 23.0.1 and later always write it to the global config (`~/.config/stellar` by default). They deprecated `--global`, and 26.0.0 removed it, so these commands leave it out.

This folder's `.gitignore` and the repository's root `.gitignore` both ignore `.stellar/` and `.soroban/`. Check `git status` before committing anything.

```sh
stellar contract deploy \
  --wasm target/wasm32v1-none/release/pera_demo.wasm \
  --source pera-demo-deployer \
  --network testnet \
  --salt 644e6c96cb0389e80dc1b0aef43ddf0033837793cdd5628fb924f00364375a7c \
  -- \
  --usdc CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA
```

`make deploy` builds and runs the same command (variables `DEPLOYER`, `NETWORK`, `USDC_SAC`, `SALT`, `WASM`). It prints the contract id (`C…`).

- `--usdc`, after `--`, is the constructor argument: Circle's testnet USDC SAC, `USDC.sac` in `packages/core/src/constants.ts`. To recompute it: `stellar contract id asset --asset USDC:GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5 --network testnet`.
- `--salt` is sha256 of `pera-demo-v1`. A contract id derives from the network passphrase, the deployer's address and the salt, so the same key and salt give the same id again after a testnet reset. While a contract with that salt exists, deploying again fails: for new Wasm, use the hash of `pera-demo-v2` (`printf pera-demo-v2 | shasum -a 256`). Without `--salt` (`make deploy SALT=`) every deploy gets a new id.

## Wire it into pera

1. Set `DEMO_CONTRACT_ID=C…` in the API's environment (Dokploy; `.env` locally) and restart the API. The env schema refuses anything that is not a contract id.
2. The default policy needs no code change. `deploymentDefaultPolicy` (`apps/api/src/services/loaders.ts`) passes `DEMO_CONTRACT_ID` to `defaultPolicy` (`packages/policy/src/defaults.ts`), which makes it the only entry of `writeContracts`. That is the policy of every owner who has not saved one.
3. An owner who saved a policy (`PUT /v1/policy`) keeps the `writeContracts` saved there and adds a new id on the dashboard's policy screen. An auto grant keeps the list it was signed with: auto `write` on a new id needs a new grant.
4. Assistants find the id in the `wallet` tool's `policy.write_contracts`.

## Call it by hand

With stellar-cli, from `contracts/demo` (see [Deploy to testnet](#deploy-to-testnet) for where keys land) and any funded testnet identity (`alice` here), after `DEMO=C…`:

```sh
stellar keys generate alice
stellar keys fund alice --network testnet
stellar contract invoke --id $DEMO --source alice --network testnet -- ping --note "hello from pera"
```

`ping` returns the note; stellar.expert shows the `ping` event on the transaction.

For `tip`, `alice` needs a USDC trustline and testnet USDC from https://faucet.circle.com (Stellar testnet). The trustline command needs a stellar-cli with `tx new` (unverified):

```sh
stellar tx new change-trust --source alice --line USDC:GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5 --network testnet
stellar contract invoke --id $DEMO --source alice --network testnet -- tip --from alice --amount 5000000
stellar contract invoke --id CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA --source alice --network testnet -- balance --id $DEMO
```

`--from alice` with `--source alice`: alice's authorization rides on the transaction's signature, as it does in pera, where the owner is the source of every call. `balance` writes nothing, so the CLI only simulates it.

Through pera, this is what an assistant sends to `write`:

```json
{ "contract_id": "C…", "function": "ping", "args": { "note": "hello from pera" }, "reason": "Show the write tool" }
{ "contract_id": "C…", "function": "tip", "args": { "from": "G… (the owner's wallet)", "amount": "5000000" }, "reason": "Tip 0.5 USDC to the demo" }
```

- `from` must be the owner's own address (the `wallet` tool shows it). Any other address needs a signature pera cannot give: `foreign_auth_required`.
- With the default policy, a tip above 1 USDC is denied (`cap.per_call`), and so is one that would take the last 24 hours above 5 USDC (`cap.daily`). Without a grant the answer is `pending_approval` and the owner signs on the dashboard card.
- For the evidence, `tip` puts a USDC flow on the card (contract, amount, recipient); `ping` shows a call that moves nothing.

## Keep it alive

The contract instance and its Wasm are persistent ledger entries with a time to live. The contract never extends it, so callers never pay that rent. Before a demo or a recording, or when pera reports `simulation_restore_required`, extend or restore both from the deployer's machine (flags unverified):

```sh
stellar contract extend --id $DEMO --ledgers-to-extend 535679 --source pera-demo-deployer --network testnet
stellar contract extend --wasm target/wasm32v1-none/release/pera_demo.wasm --ledgers-to-extend 535679 --source pera-demo-deployer --network testnet
stellar contract restore --id $DEMO --source pera-demo-deployer --network testnet
```

535679 ledgers is about a month.

## Testnet reset

A reset wipes every account and contract on testnet (announced about two weeks ahead).

1. `stellar keys fund pera-demo-deployer --network testnet`: same key, same address, new account.
2. The USDC SAC id derives from the asset and the network passphrase, so the constructor argument stays the same as long as Circle keeps its issuer. Tips work again once Circle's USDC is back on testnet.
3. Deploy again with the same command (`make deploy`; it builds first). With the same key and salt the id comes out the same: compare it with `DEMO_CONTRACT_ID`.
4. If the id changed (another key or salt): update `DEMO_CONTRACT_ID` and restart the API; owners with a saved policy replace the id in `writeContracts`. Auto grants end anyway, because the reset removes every owner's `pera.grant` record.
5. Old transaction hashes return 404 on Horizon; `evidence:verify` marks them as archived (plan 10).

## Files

| File | What |
|---|---|
| `Cargo.toml` | crate `pera-demo`, soroban-sdk 22, Wasm release profile |
| `src/lib.rs` | the contract |
| `src/test.rs` | tests with soroban-sdk testutils |
| `Makefile` | `make test`, `make build`, `make deploy` |
| `.gitignore` | `target/`, `test_snapshots/`, local stellar-cli config |

`pnpm check:custody` scans `Cargo.toml` (TOML) but not Rust, Markdown or the Makefile. Nothing in this folder holds or loads a key.
