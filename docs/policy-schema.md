# Policy and grant rules

Every `sign`, `write`, `swap`, `bridge` and `pay` call is checked against the owner's policy, which answers `deny`, `ask` or `allow` (plan 5.2; SOW D1.8 to D1.11, D2.9 to D2.12). This page describes the two JSON documents involved and how `evaluate()` in `packages/policy` decides.

- The policy is the owner's current settings. It is stored per user in versions (`PUT /v1/policy` adds one and the latest counts; a user who never saved one gets the deployment default) and applies to every call in every mode.
- The grant rules are the policy fields plus the wallet, pera's signer, the network, the assistants covered and the validity window. When the owner makes an auto grant, the owner's wallet writes their hash on chain as `pera.grant`. `allow` exists only inside an active grant, and only when the current policy and the signed rules both allow the call.

Source: `packages/policy/src/schema.ts` (both schemas), `defaults.ts`, `rules.ts`, `evaluate.ts`, `deny.ts` (rules 1 to 3), `allow.ts` (rule 4), `hash.ts` and `grant.ts`. The [generated reference](#generated-reference) at the end is written from that code: the rule codes, the default policy, the fixed bounds and both JSON Schemas.

## Fields

"both" means the field is in the policy and in the grant rules; "grant" means only in the grant rules. Both schemas are strict: an unknown field is refused.

| Field | In | Accepts | Meaning |
|---|---|---|---|
| `version` | both | `1` | Schema version. 1 is the only one. |
| `autoTools` | both | up to 5 of `sign`, `write`, `swap`, `bridge`, `pay` | D1.8a. Tools that may run without asking, and only inside an active grant: the tool must be listed in the current policy and in the grant rules. Empty: every call asks or is denied. |
| `perCall` | both | asset contract id → stroops | D1.8b. The most one call may move of each asset; for XLM, fees included. See [Caps](#caps). |
| `daily` | both | asset contract id → stroops | D1.8c. The most all calls together may move of each asset in any 24 hours (rolling). The same assets as `perCall`, each at least its `perCall` value. |
| `writeContracts` | both | up to 50 contract ids (`C…`) | D1.8d. Contracts `write` may call. Empty: `write` is denied for every contract. |
| `payPayees` | both | up to 50 account ids (`G…`) | D1.8e. Stellar accounts `pay` may pay, whatever the host. |
| `payDomains` | both | up to 50 host names | D1.8e. Hosts `pay` may pay; `*.example.com` covers strict subdomains. See [Allowlists](#allowlists). |
| `bridgeDestination` | both | `0x` and 40 hex digits, or `null` | D1.8g. The only Base Sepolia address `bridge` may mint to. Set only by the owner's SEP-53 signed registration (`POST /v1/bridge-destination`, then `/confirm`): `PUT /v1/policy` refuses the field, and the evaluated policy always takes it from the confirmed registration. Stored lower-case. The grant rules keep the value it had when they were built. |
| `wallet` | grant | account id (`G…`) | The owner's Stellar wallet. |
| `signerId` | grant | 1 to 128 characters | Privy key quorum id of pera's authorization key: the signer the owner adds to the wallet for the grant. |
| `network` | grant | `"stellar:testnet"` | CAIP-2 id of the network. Nothing else is accepted. |
| `agentTokenHashes` | grant | 1 to 20 lower-case sha256 hex digests | sha256 of each `pat_` token (the whole token string) whose assistant may run tools without asking. |
| `createdAt` | grant | UTC timestamp exactly as `Date.prototype.toISOString()` prints it, such as `2026-12-16T10:00:00.000Z` | When the rules were built. |
| `expiresAt` | grant | same as `createdAt` | D1.8h. After `createdAt` and at most 30 days later. Allow ends at this instant, also before the expiry job has ended the grant. |

D1.8f, swap output only to the owner, has no field on purpose: it is a fixed rule (`swap_recipient_not_owner`) and `swap` takes no recipient.

The schemas normalise what they accept: lists sorted and without duplicates, `bridgeDestination` lower-case, domains normalised (see below). A policy can be sent in any order and is stored normalised. A published rule set must already be in normalised form: its hash covers the exact JSON, and `verifyGrantRules` refuses rules the schema would rewrite (`not_normalized`).

## Default policy

A user who never saved a policy gets `defaultPolicy()` with two values from the deployment's environment (`deploymentDefaultPolicy` in `apps/api/src/services/loaders.ts`):

- `writeContracts`: `[DEMO_CONTRACT_ID]` when that variable is set (pera's demo contract), else empty.
- `payDomains`: the host of `DEMO_RESOURCE_URL` when it is set (the demo x402 resource), else empty.

So, with nothing changed: no tool runs without asking (`autoTools` is empty), USDC and XLM are capped, `write` reaches only the demo contract, `pay` only the demo resource's host, and `bridge` is denied until the owner registers a destination. Other assets have no cap, so nothing that moves them ever runs without asking (condition j). The JSON and the caps in units and stroops are in the [generated reference](#generated-reference).

## Allowlists

The lists are exact: an empty list allows nothing, and the only pattern is a leading `*.` in `payDomains`.

### write

- From the input alone, before anything is read from the network, `contract_id` must be in `writeContracts`; otherwise deny `write_allowlist`.
- Once the call is built, every root call in it must be in `writeContracts` too (same code).
- To run without asking (condition k), every root call, and every nested call the owner authorizes, must be one of: a contract in `writeContracts` of both the policy and the grant rules; the asset contract of an asset capped in both; for `swap`, a known Soroswap function that pays the owner; for `bridge`, `deposit_for_burn` on the CCTP TokenMessengerMinter. Anything else asks `call_not_allowed`.

### pay

Either list is enough:

- `payDomains`: the URL's host (lower-case, punycode, without the port) equals an entry, or the entry is `*.example.com` and the host is a strict subdomain. `a.example.com` and `a.b.example.com` match; `example.com` and `evilexample.com` do not.
- `payPayees`: the offer's `payTo` is in the list.

In order:

1. From the URL alone, before any request is sent to it: a host that matches no entry is denied `pay_allowlist` when `payPayees` is empty.
2. Otherwise pera reads the 402. Without a domain match, the offer's `payTo` must be a listed payee, else `pay_allowlist`.
3. Without a domain match, every transfer and allowance in the built payment must also go to a listed payee (same code).
4. To run without asking (condition l), the payment's value may only reach the offer's `payTo`.

Domain entries are normalised when stored: trimmed, lower-case, punycode. IP literals, ports, paths, credentials, single-label names such as `localhost`, and a `*` anywhere other than a leading `*.` are refused. `"API.Example.com"` is stored as `api.example.com`.

### Who value may reach without asking

Condition l, per tool. `sign` and `write`: the owner, `payPayees` and `writeContracts` (each in both the policy and the grant rules). `pay`: the offer's `payTo`. `bridge`: the CCTP TokenMessengerMinter. `swap`: not checked here; its output going to the owner is a fixed rule.

### bridge

Not a list but one address, `bridgeDestination`. With no registered address: deny `bridge_destination_missing`. A requested `destination`, or a burn's mint recipient, other than the registered address: deny `bridge_destination_mismatch`. A burn to a CCTP domain other than 6 (Base Sepolia): deny `bridge_domain_not_base`.

## Caps

- Keys are asset contract ids: the Stellar Asset Contract (SAC) id for classic assets and for native XLM, the token contract for SEP-41 tokens. On testnet, XLM is `CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC` and Circle USDC is `CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA`.
- Values are stroops: base-10 integer strings with no sign, decimal point or leading zero. Stellar amounts have 7 decimals, so `10000000` is 1 USDC, `100000000` is 10 XLM and `1` is 0.0000001 of the asset.
- `perCall` and `daily` must cap the same assets, and each `daily` value must be at least the asset's `perCall` value. The schema refuses anything else.
- What a call moves, per asset, over all its steps: transfers out of the owner's wallet, allowances the owner grants (`approve`), and the most the owner can pay in fees, counted as XLM (the declared fee when the owner pays it; for a fee bump around the owner's transaction, the inner fee when that is larger). A bridge's USDC counts once: the largest of the requested amount, the approve and the burn.
- The request alone already counts before anything is built: `swap` its input amount (or the quote's), `bridge` its amount as USDC, `pay` the offer's amount, `sign` the effects of the given transaction. `write` counts once built.
- `cap.per_call`: the call moves more of an asset than its `perCall` value.
- `cap.daily`: the last 24 hours' usage plus this call exceed the asset's `daily` value. Usage counts reserved, settled and unknown spend: an outcome pera could not confirm counts as spent. An allowed call reserves what it moves under the user's spend lock, so calls running at the same time cannot pass a cap together; a card the owner approves reserves when it is prepared.
- An asset without a cap is never denied by the caps, but nothing that moves it runs without asking (condition j, `asset_without_cap`).
- A cap of `"0"` denies every call that moves the asset. For XLM that includes fees: every transaction the owner pays a fee for.

## rulesHash

- rulesHash is the lower-case hex SHA-256 of the UTF-8 bytes of the rules' RFC 8785 canonical JSON (JCS): `grantRulesHash` in `packages/policy/src/hash.ts`. JCS sorts object keys by UTF-16 code units, leaves out whitespace, escapes strings as `JSON.stringify` does and writes numbers in ECMAScript form. Arrays keep their order, which is why the schema sorts every list.
- The grant transaction the owner signs has one operation, `manageData` named `pera.grant` with the 32 raw hash bytes as value, and the text memo `pera grant`. Horizon shows the value in base64.
- `GET /v1/public/grants/:hash` needs no login. For a grant whose record reached the chain it returns `{ rules, rulesHash, status, manageDataTx, explorer }`, so anyone can hash `rules` again and compare the result with the account's `pera.grant`.
- `verifyGrantRules(json, hash)` checks a published rule set. It hashes the input exactly as given, then requires it to parse as grant rules and to be in normalised form already. It answers `ok` with the rules, or one of `invalid_expected_hash`, `invalid_json`, `not_canonicalizable`, `hash_mismatch`, `invalid_rules`, `not_normalized`.
- Condition e recomputes the hash from the stored rules on every evaluation that reaches it and compares it with `pera.grant`, read from the chain, uncached, right before the decision. A stored hash is never trusted.

### Worked example

The default caps, `pay` in `autoTools`, one pay domain, a seven-day grant and one assistant. The wallet is the account id of 32 bytes of `0x01` and the token is the string `pat_example`; both exist only for this example. `scripts/gen-policy-schema.test.ts` recomputes every value below from `packages/policy`.

The rules as pera builds them (`buildGrantRules`, in schema field order):

<!-- worked-example: rules -->
```json
{
  "version": 1,
  "autoTools": [
    "pay"
  ],
  "perCall": {
    "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA": "10000000",
    "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC": "100000000"
  },
  "daily": {
    "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA": "50000000",
    "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC": "1000000000"
  },
  "writeContracts": [],
  "payPayees": [],
  "payDomains": [
    "x402.example.com"
  ],
  "bridgeDestination": null,
  "wallet": "GAAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQDZ7H",
  "signerId": "example-key-quorum-id",
  "network": "stellar:testnet",
  "agentTokenHashes": [
    "8a6398af60f41b80b6c5c41670206253acf42b83cd0d9fab089ba597f9d9fb3f"
  ],
  "createdAt": "2026-12-16T10:00:00.000Z",
  "expiresAt": "2026-12-23T10:00:00.000Z"
}
```

Their JCS form, one line:

<!-- worked-example: jcs -->
```text
{"agentTokenHashes":["8a6398af60f41b80b6c5c41670206253acf42b83cd0d9fab089ba597f9d9fb3f"],"autoTools":["pay"],"bridgeDestination":null,"createdAt":"2026-12-16T10:00:00.000Z","daily":{"CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA":"50000000","CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC":"1000000000"},"expiresAt":"2026-12-23T10:00:00.000Z","network":"stellar:testnet","payDomains":["x402.example.com"],"payPayees":[],"perCall":{"CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA":"10000000","CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC":"100000000"},"signerId":"example-key-quorum-id","version":1,"wallet":"GAAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQDZ7H","writeContracts":[]}
```

rulesHash, the sha256 of that line:

<!-- worked-example: hash -->
```text
44a01b26587a20abbd3f02ca8c29fcd9a82f10247c603af479cee1a48addb254
```

The `pera.grant` value as Horizon shows it, the same 32 bytes in base64:

<!-- worked-example: horizon -->
```text
RKAbJlh6IKu9PwLKjCn82agvECR8YDr0ec7hpIrdslQ=
```

By hand (on Linux, `sha256sum` instead of `shasum -a 256`):

```sh
printf '%s' '<the JCS line above>' | shasum -a 256
printf '%s' 44a01b26587a20abbd3f02ca8c29fcd9a82f10247c603af479cee1a48addb254 | xxd -r -p | base64
printf '%s' pat_example | shasum -a 256    # agentTokenHashes[0]
```

## Evaluation order

`evaluate()` is pure: no I/O and no clock reads. The caller passes the current time, the rolling usage, the grant and the chain state, so the same input always gives the same decision. The operations pipeline (`apps/api/src/services/operations.ts`) calls it in two phases.

### Request phase

Twice per call, before anything is built or signed:

1. on the tool input alone, before any outbound request (for `pay`, only the URL's host);
2. after the tool's read-only lookups, on what they found (the x402 offer, the swap quote, the decoded transaction with a fresh simulation).

Only rules 1 to 3 run, and the answer is deny or continue. These rules never look at the grant, the chain state, the caller or the clock, so a call is denied the same way in ask mode and in auto mode (D1.11).

A transaction envelope names no network: the passphrase only enters its hash. pera decodes every envelope as `stellar:testnet`, except one that already carries a signature by its source (or a fee bump's fee source) that fails over the testnet hash and verifies over the public network's or futurenet's: its effects name that network, and rule 1 denies the call with `network_not_testnet` from the input alone.

### Effects phase

Step 0 is built from fresh chain state and decoded: operations, contract calls and authorizations, transfers, allowances, fees and validity. Then, in order:

1. Fixed rules, deny: `network_not_testnet`, `source_not_owner`, `forbidden_op` (setOptions, accountMerge), `pera_data_key`, `pera_message`, `swap_recipient_not_owner`, `bridge_destination_missing`, `bridge_destination_mismatch`, `bridge_domain_not_base`, `x402_offer_unsupported`.
2. Allowlists, deny: `write_allowlist`, `pay_allowlist`.
3. Caps, deny: `cap.per_call`, `cap.daily`.
4. Allow conditions, checked from a to q. Allow, with `grant_allow`, only if all hold:
   - a, b. An active grant. `no_grant` when there is none, or the latest is a draft or recorded but not yet active; `grant_expired` when it ended by expiry; `grant_ended` when it ended another way (kill switch, signer removed, record removed, replaced).
   - c. The current time is before `expiresAt`: `grant_expired`.
   - d. The rules name this wallet and `stellar:testnet`: `grant_record_mismatch`.
   - e. The owner's `pera.grant` holds the rules' hash: `grant_record_mismatch`.
   - f. The calling token's hash is in `agentTokenHashes`: `agent_not_in_grant`.
   - g. The tool is in `autoTools` of the policy and of the rules: `tool_not_auto`.
   - h. Rules 1 to 3 pass again with the grant rules in place of the policy: `grant_rules_violation` (the reason names the rule).
   - i. Every step was simulated and fully decoded: `simulation_failed`, `not_fully_decoded`.
   - j. Every asset leaving the wallet is capped in both: `asset_without_cap`.
   - k. Every root call, and every nested call the owner authorizes, is allowed (see [write](#write)): `call_not_allowed`.
   - l. Value reaches only allowed parties (see [who value may reach](#who-value-may-reach-without-asking)): `creditor_not_allowed`.
   - m. Every operation has the owner as source and is one that may run without asking: a contract call (not for `pay`); `payment`, and `manageData` outside `pera.`, for `sign` only; `changeTrust` to an asset capped in both (for `swap`, also to the asset bought); path payments for `swap` only. Otherwise `op_not_auto`.
   - n. Every transaction has a `maxTime`, at most 300 s ahead and not after `expiresAt`, and no precondition beyond its time bounds: `max_time_missing`, `max_time_too_far`, `preconditions_not_allowed`.
   - o. Signed authorizations and allowances expire within 120 ledgers and before `expiresAt`: `auth_expiration_too_far`, `approve_expiration_too_far`.
   - p. The declared fee, and a fee bump's inner fee, is at most 2 × the simulated fee (Soroban) or operations × 100 × 10 stroops (classic): `fee_too_high`.
   - q. Swap only: slippage at most 500 bps and the simulated output at least the quoted minimum: `slippage_too_high`, `swap_min_out`.
5. Otherwise ask, with the code of the first condition that failed.

After an allow, the pipeline evaluates once more under the user's spend lock with the current usage and reserves what the call moves; a deny or ask there wins. Tools with more than one step (`bridge`: approve, then burn; `swap`: an optional trustline, then the swap) build and check each later step the same way once the previous one has landed. A step that no longer qualifies, or whose build pera refuses (`pay_url_blocked`, `swap_xdr_rejected`, `swap_recipient_not_owner`), fails the call with `step_not_allowed` and the operation records the rule; what already landed stays.

When the owner approves a card, pera rebuilds what went stale and evaluates the effects again with the current policy and no grant: only a deny matters there. A deny closes the card and the call's result becomes `denied`, or `failed` with `step_not_allowed` when an earlier step had already landed.

### Codes from the pipeline

Four deny codes come from the pipeline, not from `evaluate()`:

- `too_many_pending`: the call would ask while 10 approvals are already open for the owner (`MAX_PENDING_APPROVALS` in `packages/db`). The call is denied and no card is made.
- `signer_removed`: pera's signer is no longer on the owner's wallet when pera signs. The grant ends (`signer_missing`) and the call is denied, or failed when an earlier step had already landed.
- `pay_url_blocked`: the guarded fetch refuses the URL. Plain http, credentials in the URL and a private or local address are refused before anything is sent; a redirect is refused after the host answered and is never followed. Refused while pera reads the 402, reads it again to rebuild the card when the owner approves, or makes the payment's own 402 read just before the authorization is signed, the call is denied with this rule in both modes (in ask mode the card closes). Refused at the paid request, after the authorization was signed, the call fails (refused before anything was sent) or is `unknown` (a redirect answered it).
- `swap_xdr_rejected`: the transaction the swap route built fails pera's own checks (another contract, function, source, operation or authorization, or less than the quote). The call is denied with this rule in both modes, and when the owner approves the card closes the same way. A swap step built once the call is running fails the call with `step_not_allowed` instead, and the operation records the rule: after the trustline landed, in both modes; in auto mode also when step 0 is built again after `tx_bad_seq`.

A route transaction that pays the swap output to anyone but the owner is denied the same way, with the fixed rule `swap_recipient_not_owner`.

## When the policy changes

- The deny rules use the current policy, so a tighter policy applies from the next call, inside a grant too.
- Allow needs the current policy and the signed grant rules together (conditions g, h, j, k and l). Loosening the policy during a grant never widens what runs without asking; a wider auto mode needs a new grant.
- `bridgeDestination` in the evaluated policy always comes from the confirmed registration, never from a stored policy version.

## Generated reference

Everything between the two marker comments below is written by `scripts/gen-policy-schema.ts` from the code. Regenerate it with `pnpm docs:policy-schema` (which runs `tsx scripts/gen-policy-schema.ts`); `pnpm docs:policy-schema --check` exits 1 when the block is stale and writes nothing. `scripts/gen-policy-schema.test.ts` runs that check, so `pnpm test` fails while the block is stale.

<!-- BEGIN GENERATED: scripts/gen-policy-schema.ts writes this block from packages/policy. Do not edit it here: change the code, then run pnpm docs:policy-schema. -->

### Rule codes

Every code in `packages/policy/src/rules.ts`, in its order: 40 codes, 18 deny, 21 ask, 1 allow. A decision's reason starts with the meaning shown here and may add a detail. An ask code names the first allow condition that failed.

| Code | Verdict | Step | Meaning |
|---|---|---|---|
| `network_not_testnet` | deny | 1 fixed rules | Only Stellar testnet is supported. |
| `source_not_owner` | deny | 1 fixed rules | The transaction or authorization must come from the owner's wallet. |
| `forbidden_op` | deny | 1 fixed rules | setOptions and accountMerge are never signed: one approval could take the account out of Privy. |
| `pera_data_key` | deny | 1 fixed rules | pera.\* data entries are reserved for the owner's grant record. |
| `pera_message` | deny | 1 fixed rules | Messages starting with "pera:" are reserved for the owner's own confirmations. |
| `swap_recipient_not_owner` | deny | 1 fixed rules | Swap output may only go to the owner's wallet. |
| `bridge_destination_missing` | deny | 1 fixed rules | No EVM destination is registered for bridging. |
| `bridge_destination_mismatch` | deny | 1 fixed rules | Bridge output may only go to the EVM address the owner registered. |
| `bridge_domain_not_base` | deny | 1 fixed rules | Bridging only goes to Base Sepolia (CCTP domain 6). |
| `x402_offer_unsupported` | deny | 1 fixed rules | Only x402 exact payments in testnet USDC with maxTimeoutSeconds ≤ 300 are supported. |
| `write_allowlist` | deny | 2 allowlists | The contract is not on the owner's write allowlist. |
| `pay_allowlist` | deny | 2 allowlists | Neither the domain nor the payee is on the owner's pay allowlist. |
| `cap.per_call` | deny | 3 caps | The call exceeds the owner's per-call cap. |
| `cap.daily` | deny | 3 caps | The call would exceed the owner's daily cap. |
| `too_many_pending` | deny | pipeline | Too many approvals are already waiting for the owner. |
| `signer_removed` | deny | pipeline | The owner removed pera's signer; auto mode has ended. |
| `pay_url_blocked` | deny | pipeline | The URL is not a public https endpoint (private address, plain http or a redirect). |
| `swap_xdr_rejected` | deny | pipeline | The transaction the swap route built fails pera's own checks (contract, source, operations, authorization or quoted amounts). |
| `no_grant` | ask | 4 allow conditions | No auto grant is active: the owner decides. |
| `grant_expired` | ask | 4 allow conditions | The auto grant has expired: the owner decides. |
| `grant_ended` | ask | 4 allow conditions | The auto grant has ended: the owner decides. |
| `grant_record_mismatch` | ask | 4 allow conditions | The grant record on the owner's account does not match the grant rules. |
| `agent_not_in_grant` | ask | 4 allow conditions | This assistant is not covered by the auto grant. |
| `tool_not_auto` | ask | 4 allow conditions | This tool is not set to run without asking. |
| `grant_rules_violation` | ask | 4 allow conditions | The call is outside the rules the owner signed for the grant. |
| `not_fully_decoded` | ask | 4 allow conditions | Some effects could not be decoded with certainty. |
| `simulation_failed` | ask | 4 allow conditions | The transaction could not be simulated (for example: no trustline or balance). |
| `asset_without_cap` | ask | 4 allow conditions | An asset leaving the wallet has no cap in the policy. |
| `call_not_allowed` | ask | 4 allow conditions | The owner would authorize a contract call outside the allowlists. |
| `creditor_not_allowed` | ask | 4 allow conditions | Value would reach an address that is not the owner, an allowed payee or an allowed contract. |
| `op_not_auto` | ask | 4 allow conditions | The transaction contains an operation that always needs the owner. |
| `max_time_missing` | ask | 4 allow conditions | The transaction has no expiry (maxTime). |
| `max_time_too_far` | ask | 4 allow conditions | The transaction stays valid for too long. |
| `preconditions_not_allowed` | ask | 4 allow conditions | The transaction sets preconditions beyond its time bounds. |
| `auth_expiration_too_far` | ask | 4 allow conditions | A signed authorization would stay valid for too long. |
| `approve_expiration_too_far` | ask | 4 allow conditions | An allowance would stay valid for too long. |
| `fee_too_high` | ask | 4 allow conditions | The declared fee is far above the expected fee. |
| `swap_min_out` | ask | 4 allow conditions | The simulated swap output is below the quoted minimum. |
| `slippage_too_high` | ask | 4 allow conditions | Slippage above 5% always needs the owner. |
| `grant_allow` | allow | 4 allow conditions | Within the owner's active auto grant. |

### Default policy

`defaultPolicy()` from `packages/policy/src/defaults.ts`, called without a demo contract or demo resource host:

```json
{
  "version": 1,
  "autoTools": [],
  "perCall": {
    "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA": "10000000",
    "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC": "100000000"
  },
  "daily": {
    "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA": "50000000",
    "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC": "1000000000"
  },
  "writeContracts": [],
  "payPayees": [],
  "payDomains": [],
  "bridgeDestination": null
}
```

| Asset | Contract id | perCall | daily |
|---|---|---|---|
| USDC | `CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA` | 1 USDC (`10000000` stroops) | 5 USDC (`50000000` stroops) |
| XLM | `CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC` | 10 XLM (`100000000` stroops) | 100 XLM (`1000000000` stroops) |

### Fixed bounds

Not owner-configurable (`packages/policy/src/limits.ts`, `schema.ts`; ledger time and base fee from `packages/core/src/constants.ts`).

| Bound | Value | Constant |
|---|---|---|
| Grant length when the owner picks none | 7 days | `GRANT_DEFAULT_DAYS` |
| Longest grant (`expiresAt` minus `createdAt`) | 30 days | `GRANT_MAX_DAYS` |
| x402 offer `maxTimeoutSeconds` (fixed rule) | more than 0, at most 300 s | `X402_MAX_TIMEOUT_SECONDS` |
| Auto: a transaction's `maxTime` | at most 300 s ahead and not after `expiresAt` | `AUTO_MAX_TX_SECONDS` |
| Auto: authorization and allowance expiry | at most 120 ledgers ahead (about 600 s at 5 s a ledger) and within the ledgers left before `expiresAt` | `AUTO_MAX_AUTH_LEDGERS` |
| Auto: Soroban transaction fee | at most 2 × the simulated fee | `AUTO_SOROBAN_FEE_FACTOR` |
| Auto: classic transaction fee | at most operations × 100 × 10 stroops | `BASE_FEE_STROOPS`, `AUTO_CLASSIC_FEE_FACTOR` |
| Auto: swap slippage | at most 500 bps | `AUTO_MAX_SLIPPAGE_BPS` |

### Policy JSON Schema

`z.toJSONSchema(PolicySchema, { io: "input" })`: what the policy schema accepts. The cross-field checks (perCall and daily name the same assets, daily at least perCall) have no JSON Schema form.

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "title": "pera policy",
  "type": "object",
  "properties": {
    "version": {
      "type": "number",
      "const": 1
    },
    "autoTools": {
      "maxItems": 5,
      "type": "array",
      "items": {
        "type": "string",
        "enum": [
          "sign",
          "write",
          "swap",
          "bridge",
          "pay"
        ]
      }
    },
    "perCall": {
      "type": "object",
      "propertyNames": {
        "type": "string",
        "pattern": "^C[A-Z2-7]{55}$",
        "description": "Soroban contract id (C…). The server also checks the StrKey checksum."
      },
      "additionalProperties": {
        "type": "string",
        "pattern": "^(0|[1-9][0-9]{0,38})$"
      }
    },
    "daily": {
      "type": "object",
      "propertyNames": {
        "type": "string",
        "pattern": "^C[A-Z2-7]{55}$",
        "description": "Soroban contract id (C…). The server also checks the StrKey checksum."
      },
      "additionalProperties": {
        "type": "string",
        "pattern": "^(0|[1-9][0-9]{0,38})$"
      }
    },
    "writeContracts": {
      "maxItems": 50,
      "type": "array",
      "items": {
        "type": "string",
        "pattern": "^C[A-Z2-7]{55}$",
        "description": "Soroban contract id (C…). The server also checks the StrKey checksum."
      }
    },
    "payPayees": {
      "maxItems": 50,
      "type": "array",
      "items": {
        "type": "string",
        "pattern": "^G[A-Z2-7]{55}$",
        "description": "Stellar account id (G…). The server also checks the StrKey checksum."
      }
    },
    "payDomains": {
      "maxItems": 50,
      "type": "array",
      "items": {
        "type": "string",
        "description": "Host name such as api.example.com or *.example.com. The server stores it lower-case and in punycode and refuses IP literals, ports, paths and single-label names."
      }
    },
    "bridgeDestination": {
      "anyOf": [
        {
          "type": "string",
          "pattern": "^0x[0-9a-fA-F]{40}$"
        },
        {
          "type": "null"
        }
      ]
    }
  },
  "required": [
    "version",
    "autoTools",
    "perCall",
    "daily",
    "writeContracts",
    "payPayees",
    "payDomains",
    "bridgeDestination"
  ],
  "additionalProperties": false
}
```

### Grant rules JSON Schema

`z.toJSONSchema(GrantRulesSchema, { io: "input" })`. Not expressible here: the cap checks above, `expiresAt` after `createdAt` and at most 30 days later, and the normalised form a published rule set must already have (sorted unique lists, lower-case `bridgeDestination`).

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "title": "pera grant rules",
  "type": "object",
  "properties": {
    "version": {
      "type": "number",
      "const": 1
    },
    "autoTools": {
      "maxItems": 5,
      "type": "array",
      "items": {
        "type": "string",
        "enum": [
          "sign",
          "write",
          "swap",
          "bridge",
          "pay"
        ]
      }
    },
    "perCall": {
      "type": "object",
      "propertyNames": {
        "type": "string",
        "pattern": "^C[A-Z2-7]{55}$",
        "description": "Soroban contract id (C…). The server also checks the StrKey checksum."
      },
      "additionalProperties": {
        "type": "string",
        "pattern": "^(0|[1-9][0-9]{0,38})$"
      }
    },
    "daily": {
      "type": "object",
      "propertyNames": {
        "type": "string",
        "pattern": "^C[A-Z2-7]{55}$",
        "description": "Soroban contract id (C…). The server also checks the StrKey checksum."
      },
      "additionalProperties": {
        "type": "string",
        "pattern": "^(0|[1-9][0-9]{0,38})$"
      }
    },
    "writeContracts": {
      "maxItems": 50,
      "type": "array",
      "items": {
        "type": "string",
        "pattern": "^C[A-Z2-7]{55}$",
        "description": "Soroban contract id (C…). The server also checks the StrKey checksum."
      }
    },
    "payPayees": {
      "maxItems": 50,
      "type": "array",
      "items": {
        "type": "string",
        "pattern": "^G[A-Z2-7]{55}$",
        "description": "Stellar account id (G…). The server also checks the StrKey checksum."
      }
    },
    "payDomains": {
      "maxItems": 50,
      "type": "array",
      "items": {
        "type": "string",
        "description": "Host name such as api.example.com or *.example.com. The server stores it lower-case and in punycode and refuses IP literals, ports, paths and single-label names."
      }
    },
    "bridgeDestination": {
      "anyOf": [
        {
          "type": "string",
          "pattern": "^0x[0-9a-fA-F]{40}$"
        },
        {
          "type": "null"
        }
      ]
    },
    "wallet": {
      "type": "string",
      "pattern": "^G[A-Z2-7]{55}$",
      "description": "Stellar account id (G…). The server also checks the StrKey checksum."
    },
    "signerId": {
      "type": "string",
      "minLength": 1,
      "maxLength": 128
    },
    "network": {
      "type": "string",
      "const": "stellar:testnet"
    },
    "agentTokenHashes": {
      "minItems": 1,
      "maxItems": 20,
      "type": "array",
      "items": {
        "type": "string",
        "pattern": "^[0-9a-f]{64}$"
      }
    },
    "createdAt": {
      "type": "string",
      "pattern": "^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}\\.\\d{3}Z$"
    },
    "expiresAt": {
      "type": "string",
      "pattern": "^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}\\.\\d{3}Z$"
    }
  },
  "required": [
    "version",
    "autoTools",
    "perCall",
    "daily",
    "writeContracts",
    "payPayees",
    "payDomains",
    "bridgeDestination",
    "wallet",
    "signerId",
    "network",
    "agentTokenHashes",
    "createdAt",
    "expiresAt"
  ],
  "additionalProperties": false
}
```

<!-- END GENERATED -->
