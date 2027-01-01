# Evidence

`evidence/evidence.json` lists every testnet transaction and link that proves a SOW item (plan 10, SOW §6.1). `pnpm evidence:verify` checks each entry, keeps the chain's JSON for each verified transaction in `evidence/tx/<hash>.json` and writes [docs/evidence.md](../docs/evidence.md).

The table at the top of [docs/evidence.md](../docs/evidence.md) says which items still have no entry. The link entries (video, D1 recording, npm package, hackathon deletion commit) are added when their URLs exist: a placeholder would only fail the link check.

## Running it

```sh
pnpm evidence:verify                    # Horizon testnet, the Base Sepolia RPC, Iris, the links and the hackathon hosts
pnpm evidence:verify --offline          # only the JSON in evidence/tx, no request at all
pnpm evidence:verify --date 2026-12-21  # the date docs/evidence.md shows (default: the run's UTC date)
```

`--manifest`, `--out` and `--tx-dir` take other paths. The exit code is 0 when no check failed, 1 when one did, and 2 for a usage error or an invalid manifest. The verifier needs the network, so it is not part of `pnpm test` or ci.yml.

`BASE_SEPOLIA_RPC_URL` selects the Base Sepolia RPC (default `https://sepolia.base.org`). It is never printed or stored, because a provider URL may carry an API key.

## Entries

Every entry has `type`, `id` (a lower-case slug, also its anchor in docs/evidence.md), `title` and `sow` (the SOW items it proves), and optionally `deviations` (gaps from G1-G6 beyond the ones its kind always carries) and `note`.

A transaction (`type: "tx"`) adds `mode`, `network`, `hash`, `explorer` (the canonical testnet page: `https://stellar.expert/explorer/testnet/tx/<hash>` or `https://sepolia.basescan.org/tx/<hash>`) and `date` (the UTC day of its ledger or block). A Stellar one also has `owner`, the owner's G address, and `expect`: the Horizon operation type `op`; for `invoke_host_function` the `contract` and `function` called, both required; and optionally a `recipient` the transaction must credit.

| mode | Fields | For |
|---|---|---|
| `ask` | `tool`, `operation_id`, `approval_id`, `mcp_client` (`name`, `version`), `reason` (the assistant's text on the approval card) | a tool call the owner approved |
| `auto` | `tool`, `operation_id`, `grant_tx`, `rules_hash`, `expires_at`, and the public rules: `grant_rules` (the JSON) or `grant_rules_url` (`GET /v1/public/grants/:hash`) | a tool call inside an auto grant |
| `owner` | `operation_id` (optional); `rules_hash` for the grant record | the trustline and the grant record |
| `spike` | `operation_id` (optional) | the Day-1 gate transaction |
| `relayer` | `tool: "bridge"`, `network: "base-sepolia"`, `operation_id` | the Base Sepolia mint of a bridge |

A swap needs `route` (`soroswap` or `classic`); only a Soroswap swap fills the plan 10 row, and it names the router or aggregator it called in `expect.contract`. A bridge entry's `hash` is the burn, and it needs `bridge`: `iris` (the Iris messages URL of the burn), `mint` (the Base Sepolia hash), `evm_address` (the registered address) and `registration` (`message`, `signature`): the owner's SEP-53 signature of the dashboard's `pera:bridge-destination` message. The mint is its own `relayer` entry with the same `operation_id`; the schema rejects a burn without its mint and a mint that no burn names.

A link (`type: "link"`) has `kind` (`demo`, `report`, `video`, `d1_recording`, `npm`, `deletion_commit`) and an https `url`. The video and the D1 recording are unlisted YouTube videos or GitHub Release attachments.

`retired_domains` lists the hackathon hosts that must no longer answer.

## Checks

| Check | Passes when |
|---|---|
| explorer | the explorer link is the canonical testnet page of the hash (`stellarTxUrl` or `baseTxUrl` from @pera/core); a public-network or other link fails |
| exists | Horizon (or the Base Sepolia RPC) has the transaction, or it is archived after a testnet reset (below); `--offline` skips it, but fails it when the stored JSON is not the transaction's own (below) |
| successful | the transaction succeeded |
| date | its ledger or block is from the entry's `date` |
| owner | the owner's wallet is the source account; for `pay`, the payment left the owner's wallet (the x402 facilitator submits it) |
| operation | an operation of type `expect.op` is there; for a mint, `receiveMessage` on MessageTransmitterV2 |
| contract | a call to `expect.contract` and `expect.function`; for a mint, a USDC Transfer |
| recipient | `expect.recipient` was credited; for a mint, the USDC was minted to the registered address |
| route | a Soroswap router or aggregator swap call on `expect.contract`, or a classic path payment |
| trustline | owner `change_trust`: an operation by the owner for USDC from Circle's testnet issuer (`USDC` in @pera/core) with a limit above 0 |
| grant_value | the grant record's `pera.grant` value is `rules_hash` |
| grant_record | auto: the grant transaction succeeded and is the owner's; its `pera.grant` value is `rules_hash` and sha256(JCS(rules)) recomputed with @pera/policy; the rules name the owner, `expires_at` and the tool |
| grant_window | auto: the transaction's ledger is after the grant's, and it closed before `expires_at` |
| burn | `deposit_for_burn` on the TokenMessengerMinter to domain 6, with the registered address as mint recipient |
| iris | Iris attested exactly this burn: domain 27 to 6, mint recipient the registered address, sender the owner, and the manifest's mint when Iris records one |
| registration | the message starts with `pera:`, names the owner and the EVM address, and carries the owner's SEP-53 signature |
| message | the mint carried exactly the message Iris attested for the burn |
| link | the URL answers 200; a YouTube link through oEmbed, which answers 200 only for a video that exists; an npm package page through the npm registry, because npmjs.com refuses anything but a browser |
| retired | on every attempt neither `https://host/` nor `http://host/` gets an answer and nothing accepts a TCP connection on port 443 or 80: no DNS record, a refused connection or a connect timeout (ENOTFOUND, ECONNREFUSED, ETIMEDOUT, UND_ERR_CONNECT_TIMEOUT), while Horizon testnet answers, so a runner without network cannot pass it. Any HTTP answer (a 404 or a redirect included), TLS error or accepted connection counts as answering; a request that times out after connecting and other network errors prove nothing and fail |

Text from the manifest and from upstream answers is escaped in docs/evidence.md and stripped of control characters in the console.

The coverage table in docs/evidence.md lists an entry as proof of its plan 10 item only when none of its checks failed; an entry with a failed check is listed as failed. The grant record row takes only an owner `manage_data` entry with `rules_hash`, so `grant_value` compares the on-chain value.

## Stored JSON and testnet resets

Each verified transaction's JSON goes to `evidence/tx/<hash>.json`: Horizon's transaction, operations and effects as served, plus Iris's answer for a burn and, for a grant, the rules from each `grant_rules_url` its auto entries give (one copy per URL); for a mint, the raw JSON-RPC transaction, receipt and block header. A file is rewritten only when its content changes.

A stored file counts only when it is the transaction's own: for Stellar, its `hash` (or a fee bump's inner transaction hash) is the entry's, and its `envelope_xdr`, decoded on testnet, is that transaction or a fee bump around it (Horizon serves a fee bump under either hash); for Base Sepolia, the transaction's and the receipt's hash are the entry's. A file written by hand or saved under another name fails `exists`.

When Horizon later answers 404, its latest ledger is below the stored one and the oldest ledger it holds (`history_elder_ledger`) closed after the stored transaction, the testnet was reset: the entry shows "archived (pre-reset)" and every check runs on the stored JSON. A 404 while Horizon's latest ledger is past the stored one, or while its history starts before the transaction, fails `exists`. Resets are announced about two weeks ahead (the 2027 dates are not out yet); run the verifier before one, so that every hash is stored.

## Committing the results

`.github/workflows/evidence.yml` runs the verifier every day and on demand and uploads docs/evidence.md and evidence/tx as an artifact. It never commits them: a daily commit would change only the date, pushing would need a token with write access to the repository, and an archived entry or a failing check should be read by a person before it becomes the committed evidence. To update the evidence, run `pnpm evidence:verify` (or take the files from the artifact), read the diff, and commit docs/evidence.md with the new files in evidence/tx.

Until the hackathon deploy and its DNS records are deleted, the `retired` checks fail, and so does the run.
