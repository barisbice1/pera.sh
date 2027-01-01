# Threat model

This document describes the code in this repository: the API, relayer, resource server, the `pera-mcp` package and the shared packages. Where it says "plan §n", it means a section of the implementation plan, which is kept outside this repository.

The server half of the Day-1 gate (docs/gate-day1.md) ran on 1 January 2027: steps 2 to 5 passed, and `evidence/gate-day1.json` holds what Privy answered. Anything that depends on steps 6 and 7 is still marked **(not yet verified live)**.

## 1. Scope

pera is an ask-first agent wallet on Stellar testnet:

- An assistant calls pera's tools over MCP.
- For each call, the owner's policy answers deny, ask or allow.
- Ask goes to the owner, who signs in the browser with their own Privy wallet.
- Allow exists only inside an auto grant. The owner must record that grant on chain and must have added pera's Privy signer to the wallet.
- pera holds no Stellar key.

Bridged USDC goes to Base Sepolia through Circle CCTP V2.

The networks are Stellar testnet and Base Sepolia, so no funds have monetary value. The owner's Stellar address is still valid on mainnet (G5, section 8).

The dashboard and the emergency page are in scope because they ask for the owner's signatures. They live in other repositories. This document covers them only as far as this repository depends on them.

## 2. Keys and secrets

| Secret | Where it lives | What it can do | What it cannot do |
|---|---|---|---|
| **Owner's ed25519 key** | Privy's TEE, in a user-owned Stellar wallet. `POST /v1/me/bootstrap` records a wallet only if Privy reports this user as its only owner and it has no additional signers. | Sign any 32-byte hash for the owner's account, on any network. This works through the owner's browser session (`signRawHash`) and, once the owner adds it, through pera's signer. | Reach pera. It leaves the TEE only when the owner exports it (section 7). |
| **pera's authorization key** (`PRIVY_AUTHORIZATION_KEY`, P-256) | Environment of the API process.<br>`pnpm check:custody` lets its name appear in code only under `packages/privy` and in tests, `scripts/spike-*` and `packages/*/testing`. `packages/privy/src/env.ts` is the only place that reads it.<br>Kept in a closure inside the gateway.<br>A bad key fails at boot, because the gateway test-signs a dummy payload.<br>The Privy SDK's logging is off, because its debug logs would print the authorization signature.<br>The logger redacts `authorization_private_keys` and `authorization_context`. | Authorize Privy `raw_sign` as the key quorum `PRIVY_SIGNER_ID` (threshold 1).<br>Privy honours it only on wallets whose owner added that key quorum as an additional signer.<br>The same key and quorum serve every user. | Sign for a wallet that does not have pera's signer (gate step 2). It is not a Stellar key. |
| **Privy app secret** (`PRIVY_APP_SECRET`) | Environment of the API process; used only by `packages/privy`. | Authenticate pera's calls to Privy's API: wallet and signer reads, and `raw_sign` requests. | Sign on its own. On a user-owned wallet, `raw_sign` also needs a valid authorization signature (gate step 2). |
| **Relayer gas key** (`RELAYER_EVM_PRIVATE_KEY`) | The relayer process only.<br>The API's `.env` loader skips `RELAYER_*` keys and `BASE_SEPOLIA_RPC_URL`, so with the shared local `.env` the key stays out of the API process. Deployments give each app its own environment.<br>`main.ts` deletes it from `process.env` after reading it.<br>`privateKeyToAccount` appears only in `apps/relayer` (custody check). | Pay Base Sepolia gas for `receiveMessage`. It holds testnet ETH only (G3). | Touch user funds. It is not a signer on any user account. A CCTP mint's recipient and amount come from the attested burn message, not from the relayer. |
| **Agent tokens** (`pat_…`) | Shown once, at creation.<br>The database keeps only the SHA-256 (`agent_tokens.token_hash`).<br>Each token is 32 random bytes, base64url; at most 50 active per user; revocable; expires after 90 days by default, or after 1-365 days as the owner picks. | Call the MCP tools for one owner. Every call goes through the policy. With an active grant that lists the token's hash, allowed calls run without asking. | Reach `/v1`: any request there that carries a `pat_` token gets `403 pat_not_allowed`.<br>So an agent token cannot approve a card, change the policy, record a grant or register a bridge destination. |
| **Dashboard session** (Privy identity token) | The owner's browser, sent as `Authorization: Bearer` on `/v1`.<br>Verified with Privy's `verifyIdentityToken`: ES256, issuer `privy.io`, audience the app id, expiry.<br>Verification keys come from Privy's JWKS or from `PRIVY_JWT_VERIFICATION_KEY`. A fetched JWKS is used for 60 min, then fetched again; while that fetch fails, the last fetched keys stay in use with no age limit (section 6).<br>Never stored or logged. | Act as the owner on `/v1`: approve and reject cards, create, record, activate and kill grants, change the policy, create and revoke agent tokens. | Be exchanged for the owner's key at Privy (expected; not yet verified live: gate step 6). pera never accepts the Privy access token (G6, below). |
| **SSE tickets** | API process memory, stored as SHA-256. One use, valid 30 s, at most 10 live per user. | Open one `/v1/events/stream` connection. | Anything else. |
| **Database URLs** (`DATABASE_URL`, `RELAYER_DATABASE_URL`) | API and relayer environments. | Read and write pera's state. Section 8.7 covers what that means for the caps. | Sign. No column holds key material: see the migration header and the custody rule `secret-columns`. |
| **Soroswap API key** (`SOROSWAP_API_KEY`) | Environment of the API process. | Ask Soroswap's aggregator for quotes. | Move funds. pera decodes and checks each returned transaction before anyone signs it. |

No Stellar secret key exists anywhere in pera. The custody check (`scripts/check-no-custody.ts`, run in CI) refuses all of the following in production code:

- `Keypair.random`, `Keypair.fromSecret` and `Keypair.fromRawEd25519Seed`;
- `S…` seed literals;
- environment variables named like Stellar secrets;
- the hackathon's key-holding identifiers;
- secret-like columns in migrations.

### Why the dashboard sends the identity token, never the access token (G6)

Privy can exchange a user's access token for that user's signing key on the server side, using the app secret. This goes through `authorization_context.user_jwts` or `user_auth`. Plan §2 quotes Privy's documentation: "Each JWT is exchanged for the user's signing key".

pera's server holds the app secret. If the dashboard sent the access token, pera's server could sign anything for the owner during every session, grant or no grant. The line between ask and auto would then rest on pera's code alone. So pera does the following:

- The API verifies identity tokens and nothing else. `apps/api/src/http/auth.ts` calls only `verifyIdentityToken`.
- `user_jwts`, `user_auth`, `authenticateWithJwt` and `verifyAccessToken` may appear in code only in tests, `scripts/spike-*`, `packages/*/testing` and the logger's redaction list (`packages/core/src/logger.ts`). Custody rule `user-jwt-exchange` enforces this.
- CORS allows no credentials, and the API reads no cookie.
- The Privy app runs with HttpOnly cookies off, and the dashboard sends requests with `credentials: 'omit'` (plan §2 G6). These are Privy app settings and dashboard code, which live outside this repository.

Gate step 6 checks whether Privy refuses the identity token in `user_jwts` (not yet verified live). If Privy accepts it, plan §2 G6 replaces the identity token with a SEP-53 `pera:login:<nonce>:<origin>` login (`GET /v1/auth/nonce`, `POST /v1/auth/login`). This repository does not implement that fallback.

## 3. Who signs what

The table separates two things:

- **Permission** is what pera's code allows.
- **Capability** is what the keys can do, whatever pera's code does.

A compromised API process has the capability, and so does anyone who holds both pera's authorization key and the app secret.

| Signer | Mode | Permission (policy) | Capability (cryptography) |
|---|---|---|---|
| Owner | always | Not governed by pera. pera builds owner transactions (trustline, grant record, grant clear, kill) and approval cards.<br>`POST /v1/owner-tx/submit` relays only a transaction that `inspectOwnerTx` recognises as built by pera for this owner. pera checks the signature over a testnet hash it computes itself. | Any hash, on any network, through Privy (`signRawHash` in the owner's session). With the exported key, anything. |
| pera | default (no active grant) | None.<br>A call that passes rules 1-3 becomes ask. The owner signs the parked hash in the dashboard. pera checks the signature against the owner's G address, then submits. | None.<br>pera's key quorum is not on the wallet, so Privy refuses `raw_sign` (gate step 2).<br>Before calling `raw_sign`, the gateway also reads the wallet's signer list. If pera is missing, it stops with `signer_missing`. |
| pera | inside an auto grant | Only calls for which `evaluate` returns allow (section 4). In short:<br>- the tool is auto in both the policy and the grant;<br>- the calling token is listed in the grant;<br>- every outflow is capped per call and per 24 h;<br>- every contract call, creditor and operation is allowed;<br>- `maxTime` ≤ now + 300 s and authorization entries ≤ 120 ledgers;<br>- fees and slippage are bounded.<br>Rules 1-3 still apply. | Wider. While pera's key quorum is on the wallet, the authorization key plus the app secret can have Privy sign *any* 32-byte hash with the owner's key. That includes:<br>- a `setOptions` that adds a signer or changes thresholds;<br>- an `accountMerge`;<br>- any SEP-53 message;<br>- a mainnet transaction hash (`raw_sign` does not know the network: G5).<br>This lasts until the owner removes the signer. Grant expiry does not end it (G2). |
| Relayer | always | Mints only `bridge_transfers` rows that the API marked `burned`. The Iris message must be exactly that burn: domain 6, the row's recipient and amount, and pera's fixed sender, token, caller and finality. | Any Base Sepolia transaction from its gas account. No signature for the owner on Stellar or Base, and no way to change a mint's recipient or amount. |
| x402 facilitator | `pay` | Receives one authorization entry for an exact USDC transfer to the offer's payee. pera checks the asset, payee, amount and `maxLedger` before signing. | Submit that one transfer before it expires. |
| Anyone | `bridge` | — | Submit `receiveMessage` for a pera burn: `destination_caller` is zero, so anyone may mint. The recipient and amount are fixed by the burn. |

Rules 1-3 hold in every mode and only deny:

- testnet only;
- the source is the owner;
- no `setOptions` or `accountMerge`;
- no `pera.*` data keys;
- no `pera:` messages;
- swap output goes only to the owner;
- bridge output goes only to the registered destination;
- allowlists and caps.

So an owner can never approve a `setOptions` or `accountMerge` that an assistant asks for: the policy denies it before the owner sees it.

pera has a single signer for all users. If the authorization key and the app secret are compromised together, the attacker reaches every wallet that has pera's key quorum attached at that moment.

## 4. The policy

`packages/policy` (`evaluate`, pure, no I/O) decides. Rules run in order, and the first match decides.

| Stage | Verdict | Rules (`packages/policy/src/rules.ts`) |
|---|---|---|
| 1. fixed | deny | `network_not_testnet`, `source_not_owner`, `forbidden_op` (setOptions, accountMerge), `pera_data_key`, `pera_message`, `swap_recipient_not_owner`, `bridge_destination_missing`, `bridge_destination_mismatch`, `bridge_domain_not_base`, `x402_offer_unsupported` |
| 2. allowlists | deny | `write_allowlist`, `pay_allowlist` |
| 3. caps | deny | `cap.per_call`, `cap.daily` |
| pipeline | deny | `too_many_pending`, `signer_removed`, `pay_url_blocked`, `swap_xdr_rejected` (a swap route's transaction that pays anyone but the owner is denied with the fixed rule `swap_recipient_not_owner`). Once an earlier step of the call landed, the same refusal fails the call with `step_not_allowed` and the rule instead. |
| 4. auto | allow (`grant_allow`) only if every condition below holds; otherwise ask | `no_grant`, `grant_expired`, `grant_ended`, `grant_record_mismatch`, `agent_not_in_grant`, `tool_not_auto`, `grant_rules_violation`, `not_fully_decoded`, `simulation_failed`, `asset_without_cap`, `call_not_allowed`, `creditor_not_allowed`, `op_not_auto`, `max_time_missing`, `max_time_too_far`, `preconditions_not_allowed`, `auth_expiration_too_far`, `approve_expiration_too_far`, `fee_too_high`, `swap_min_out`, `slippage_too_high` |

Stages 1-3 never read the grant.

The allow conditions are:

- **a-b.** A grant exists and is active.
- **c.** Now is before the grant's `expiresAt`.
- **d-e.** The grant names this owner's wallet and testnet, and the `pera.grant` entry read from the chain for this call equals `sha256(JCS(rules))` of the stored rules.
- **f.** The caller's token hash is in `agentTokenHashes`.
- **g.** The tool is in `autoTools` of both the policy and the grant.
- **h.** The deny rules pass again with the grant's own (signed) caps and allowlists.
- **i.** Every step simulated and was fully decoded.
- **j.** Every outflow asset has a cap in both the policy and the grant.
- **k.** Every contract call is allowed.
- **l.** Every creditor is allowed.
- **m.** Every operation type is allowed.
- **n.** `maxTime` ≤ min(now + 300 s, grant expiry), and there are no preconditions beyond time bounds.
- **o.** Authorization and allowance expiry ≤ latest ledger + min(120, ledgers left in the grant).
- **p.** Fees are at most 2× the simulated fee (Soroban), or at most operations × base fee × 10 (classic).
- **q.** Slippage ≤ 500 bps, and output ≥ minOut.

The grant's rules are the policy fields plus `wallet`, `signerId`, `network`, `agentTokenHashes` (1-20), `createdAt` and `expiresAt` (at most 30 days). The policy fields are `autoTools`, `perCall`, `daily`, `writeContracts`, `payPayees`, `payDomains` and `bridgeDestination`.

The hash of these rules is what the owner signs into `pera.grant`. Changing any field, including the expiry or the token list, changes the hash, and condition d-e then fails.

## 5. Controls in every mode

- **The hash is computed for testnet before every signature (G5).** `checkSigningRequest` runs before every signature request, in ask (`askSigner`) and in auto (`autoSigner`). It recomputes the hash from the request:
  - a transaction gets its testnet transaction hash;
  - an authorization entry gets its preimage, whose expiry must equal `validUntilLedger`;
  - a message gets its SEP-53 hash.

  A mismatch throws `signing_request_mismatch`. pera's code never asks for a hash it did not compute for testnet. A compromised API is not bound by this.
- **Every signature is checked** against the owner's G address before use. For an approval, it is checked over the hash parked for that card. Envelope transactions are written to `chain_txs` as `pending` before the tool sees the signature.
- **The owner-transaction relay** accepts only pera's own shapes: trustline, grant clear, kill with or without a record. It computes the hash from the XDR; it never takes a hash from the request.
- **Only the owner can register a bridge destination.** The registration message starts with `pera:bridge-destination`, the policy denies every `pera:` message to assistants, and `bridge_destinations.message` must match `pera:%`. The policy's `bridgeDestination` is set only from a confirmed registration, never from `PUT /v1/policy`.
- **No assistant can write or delete `pera.grant`.** The policy denies every `pera.*` data key (`pera_data_key`).
- **Approval cards:**
  - One card per user can be in flight (preparing, awaiting a signature, or submitting).
  - At most 10 open cards per user; another ask becomes `too_many_pending`.
  - Each card is re-evaluated, and re-priced, when the owner opens it.
  - The signing deadline is min(now + 10 min, card validity − 60 s).
- **Untrusted input:**
  - Tool arguments with control characters are refused before anything is recorded. Strings may hold tab, LF and CR, but no other C0 control character, no DEL and no C1 control character; field names and `client_request_id` hold none.
  - Reasons are 1-280 characters.
  - `pay` fetches only `https` on port 443. It checks the address at connect time and follows no redirects.
  - `pay` caps response bodies at 8 KB and marks them untrusted.
- **MCP limits:** 30 tool calls per rolling minute and 5 in flight, per token.
- **Logs:**
  - The logger redacts the request's `authorization` and `cookie` headers, and the fields `authorization_context`, `authorization_private_keys`, `user_jwts`, `privateKey`, `secret` and `token` at the top level and up to two levels down.
  - Access logs carry method, path without query string, status and duration, but no headers.
  - The env parser never echoes values.

## 6. While pera is down

| What is down | What happens |
|---|---|
| **API** (process, host or database) | No MCP call is accepted, so nothing new is evaluated, asked or signed.<br>pera's authorization key is used only inside the API process, so no auto signature can happen.<br>Cards cannot be approved.<br>Artefacts already signed stay valid until their own expiry:<br>- transactions until `maxTime` (5 min in auto);<br>- authorization entries for at most 120 ledgers;<br>- SEP-53 messages forever. |
| **API restart** | Before the API listens, `grants.expire()` ends grants whose expiry passed during the outage. Then `approvals.reconcile()` runs:<br>- `preparing` and `awaiting_signature` cards go back to `pending`, because signing sessions live in process memory;<br>- `submitting` cards settle by their recorded outcome or a chain lookup;<br>- `received` and `running` operations become `unknown` if a signature was handed out, `failed` (`interrupted`) if nothing was signed, or the outcome of a chain lookup.<br>If either step throws, the process exits. |
| **Relayer** | It is a separate process. Burned rows wait in Postgres, and the relayer resumes from the row state. That state includes the `receiveMessage` hashes it sent (`mint_txs_sent`, written right after the broadcast, before the receipt wait), so it sends no second copy while one from before the restart is pending. A hash is lost only if the relayer stops before writing it. Anyone may mint in the meantime (section 7). |
| **Privy** | Nobody can sign, neither the owner (`signRawHash` runs in Privy) nor pera. Auto calls fail with `privy_failed` or `privy_unavailable`.<br>While Privy's JWKS cannot be fetched, identity tokens keep verifying with the last fetched keys, each until its own expiry. A key Privy rotated out stays accepted until a fetch succeeds.<br>`GET /v1/me` blanks only the signer section, so the kill switch stays reachable. The emergency page cannot work either, because it needs Privy. |
| **Stellar RPC or Horizon** | Nothing can be built, simulated or submitted. A submission without an answer is `unknown`, and `approvals.resolveUnknown` settles it later. An `unknown` x402 payment waits for RPC with its spend counted; if RPC no longer holds the ledgers it could have settled in (an outage longer than RPC's retention), it stays `unknown` and counts until it leaves the 24 h window. |

## 7. What the owner can do without pera

None of these steps needs pera's API, database or relayer.

1. **Remove pera's signer** on the emergency page. It lives in a separate repository (`pera-acil`), on its own origin, and calls Privy's `removeSigners` directly (plan §6.2). After that, Privy refuses `raw_sign` with pera's key (gate step 5: refused at t+0, +60 s and +300 s).

2. **Run the browser half of the kill switch** on the emergency page. The page builds a transaction that deletes `pera.grant` and bumps the sequence, and sends it straight to Horizon (plan §6.2). The bump is `bumpTo = txSeq + 2^32`.
   - The bump makes every transaction signed but not yet submitted fail with `tx_bad_seq`. A transaction with a `minSeqNum` precondition is the exception; auto refuses those under condition n.
   - Deleting `pera.grant` breaks condition d-e for any grant. The next auto call ends the grant as `record_removed`.

   Through the dashboard, the same kill is `POST /v1/grants/:id/kill`. That route ends the grant in the database first, then returns the transaction, which `POST /v1/owner-tx/submit` relays.

3. **Export the key** with Privy's `useExportWallet` on the emergency page.
   - Privy gives the Stellar key as 0x-hex.
   - The format is expected to be a 32-byte seed, or 64 bytes of seed followed by the public key (not yet verified live: gate step 7).
   - Remove pera's signer first. Until then, pera's key quorum can still sign with the same key.

4. **Convert the export to an `S…` key** on the owner's own machine, with Node and the Stellar SDK:

   ```sh
   # In a new, empty directory. The key never touches the disk or the shell history.
   npm init -y >/dev/null
   npm install --ignore-scripts --no-audit --no-fund @stellar/stellar-sdk@17.5.0
   cat > convert.cjs <<'EOF'
   const { Keypair } = require("@stellar/stellar-sdk");
   const hex = require("node:fs").readFileSync(0, "utf8").trim().replace(/^0x/i, "");
   if (!/^([0-9a-f]{64}|[0-9a-f]{128})$/i.test(hex)) throw new Error("expected 32 or 64 bytes of hex");
   const raw = Buffer.from(hex, "hex");
   const kp = Keypair.fromRawEd25519Seed(raw.subarray(0, 32));
   if (raw.length === 64 && !raw.subarray(32).equals(kp.rawPublicKey())) throw new Error("the last 32 bytes are not this key's public key");
   process.stderr.write(`address: ${kp.publicKey()}\n`);
   process.stdout.write(kp.secret());
   EOF
   # macOS: the copied 0x-hex export in, the S… key out, both through the clipboard.
   pbpaste | node convert.cjs | pbcopy
   ```

   - Check that the printed address is the wallet's G address.
   - Paste the `S…` key into the other wallet.
   - Clear the clipboard with `pbcopy < /dev/null` and delete the directory. Clipboard managers keep a history.
   - On Linux, use `wl-paste`/`wl-copy` or `xclip -selection clipboard`.

   This command was run here against throwaway keys, in both the 32- and 64-byte forms. It has not been run against a real Privy export.

5. **Move the funds from another Stellar wallet** that imports `S…` keys. Send them to a new account the owner controls. If the kill transaction did not land, delete `pera.grant` there too, with a `manageData` named `pera.grant` and no value. pera's policy limits assistants, not the owner, so `accountMerge` is also open to the owner.

6. **Mint a bridge transfer yourself.**
   1. Get the attested message: `GET https://iris-api-sandbox.circle.com/v2/messages/27?transactionHash=<burn tx hash>`. The burn hash is 64 hex characters, in the owner's Stellar account history.
   2. Once `status` is `complete`, take `message` and `attestation`.
   3. Call `receiveMessage(message, attestation)` on MessageTransmitterV2 `0xE737e5cEBEEBa77EFE34D4aa090756590b1CE275` on Base Sepolia (chain 84532), from any account with gas.

   The USDC goes to the recipient fixed in the burn. When the relayer runs again, it finds the nonce used and records the row as minted once Iris reports the mint hash.

## 8. Open limits

### 8.1 G1: adding the signer is headless

Privy shows no consent screen of its own when pera's key quorum is added. The consent screen is pera's dashboard. Privy accepts the change because the owner's browser session signs the wallet update (plan §2 G1; gate step 3 saw the change accepted, not the request itself). A dashboard origin that runs hostile code could add the signer without a truthful screen (section 9).

### 8.2 G2: pera cannot remove its own signer

At expiry pera stops using the grant:

- condition c fails at once;
- the `grants.expire` job ends the grant within 30 s, and also at startup;
- `grant.ended` is emitted.

The signer stays on the wallet until the owner removes it, on the dashboard or the emergency page. It is not removed when the grant ends, and not when pera comes back.

Between expiry and the owner's return, the full capability from section 3 remains with whoever holds pera's authorization key and the app secret. pera's code does not use it:

- auto signing needs an active, unexpired grant;
- every auto signature first reads the wallet's signer list from Privy;
- a missing signer ends the grant as `signer_missing`.

To help the owner clean up:

- `GET /v1/me` lists the signers (`peraSignerPresent`).
- `POST /v1/grants/:id/signer-cleared` ends a grant that is no longer in force. If `pera.grant` is still set, it also returns the transaction that clears it.
- `POST /v1/grants/:id/signer-removed` records the removal at once.

### 8.3 G3: the relayer holds a second key

It is an EVM gas key for Base Sepolia, holding testnet ETH and no user funds. A thief could spend that gas and send any Base Sepolia transaction from the account. Mints would still go to the recipient in each burn.

Low gas (below 0.002 ETH, checked every 10 min) is a log line only.

### 8.4 G4: the hackathon code

The key-holding code from the hackathon is deleted in the hackathon repository, `pera-wallet` (plan §2 G4):

- tag `hackathon-final` at `09cf7f73`;
- a deletion commit and a grep check;
- the hackathon deploy and its sponsor account removed;
- the Privy app deleted.

None of this is visible or verifiable from this repository. Here, custody rule `hackathon-custody` keeps those code paths from coming back.

### 8.5 G5: `raw_sign` does not know the network

pera computes every hash it asks for with the testnet passphrase (section 5). Still, the owner's G address is the same account key on mainnet. Whoever holds the capability in section 3 could sign mainnet transactions for it. Do not hold mainnet funds on this address.

### 8.6 G6: the identity token

See section 2. The residual risk: if Privy turned out to accept identity tokens in `user_jwts`, pera's server would hold that capability during every dashboard session (gate step 6, not yet verified live). The fallback login is not implemented.

### 8.7 The daily cap trusts the database

The daily usage is the sum of `spend_ledger` rows in `reserved`, `settled` or `unknown` over the last 24 h, read under the advisory lock `spend:<user>`. A database writer can delete or release rows, and so pass the daily cap.

The following still hold against a database writer:

- the per-call cap and the allowlists, because condition h checks them against the grant's signed rules too;
- the fixed rules, which are computed from the decoded transaction;
- the on-chain hash: stored rules cannot be widened, and the expiry and token list are part of them;
- token binding: the hash of the presented token must be in the signed rules;
- Privy's signer list, which is read live.

A database writer can also mark an ended grant active again. That gives allow only while all of these hold:

- its signed rules have not expired;
- `pera.grant` still holds their hash;
- pera's signer is attached.

The kill transaction's on-chain half closes this gap. The database half alone does not.

### 8.8 Signed artefacts outlive a kill

The kill's `bumpSequence` invalidates unsubmitted transactions. It does not affect Soroban authorization entries, which are bound to a nonce and their own `signatureExpirationLedger`. An entry signed before a kill stays usable until it expires:

- **Entries pera signs** expire at latest + 60 ledgers by default and never later than latest + 120 ledgers (`authValidUntil`). That is about 10 minutes at 5 s per ledger. In auto, they also end within the grant (condition o).
- **Bridge approvals** set the allowance to expire at latest + 120 ledgers.
- **x402 payment entries** end at the offer's `maxLedger`, which is within a timeout of at most 300 s.

A SEP-53 signature never expires.

### 8.9 The grant rules are public

`GET /v1/public/grants/:hash` needs no authentication. It returns the rules of any non-draft grant whose rules still hash to that value. Anyone who reads `pera.grant` on chain can therefore see:

- the wallet, signer id and expiry;
- the auto tools and the caps per asset;
- the allowed contracts, pay hosts and payees;
- the bridge destination;
- the agent token hashes.

The hashes are SHA-256 of 32 random bytes and do not reveal the tokens. The limits and counterparties are public by design, so that anyone can recompute the hash.

### 8.10 SEP-53 message signing in auto

If `sign` is in the grant's `autoTools`, a listed assistant can have pera sign any SEP-53 message of up to 2048 bytes without asking. Messages move no funds pera can see, so:

- no cap applies;
- the signature has no expiry;
- the SEP-53 hash carries no network passphrase, so the signature is valid wherever a verifier accepts it, including off-chain logins at other services.

Messages that start with `pera:` (after leading whitespace, case-insensitive) are always denied, in every mode. This protects the bridge destination registration.

### 8.11 Other limits

- **Single API instance.**
  - These live in process memory: per-account serialisation (`withAccountLock`), the one-card-in-flight lock, signature submission locks, signing sessions, event ordering, SSE tickets and the MCP rate limits.
  - A second instance would break these.
  - Spend, the pending-card count, policy versions and the one-live-grant rule are enforced in Postgres.
- **The relayer's database role exists only on paper.** `packages/db/sql/relayer-role.sql` defines `pera_relayer`:
  - `SELECT` on `bridge_transfers`;
  - `UPDATE` only on status, nonce, message, attestation, mint_tx, mint_txs_sent, attempts, last_error and updated_at.

  `migrate()` does not apply it. Until an operator does, `RELAYER_DATABASE_URL` may carry a full-access role.
- **The bridge needs Postgres.** The relayer cannot read PGlite, which is embedded in the API process.
- **The owner's key is reachable only through Privy until it is exported.** If Privy is down or refuses the owner's session, nobody can sign, and the emergency page cannot remove the signer or export the key.
- **The owner signs a bare hash.** `signRawHash` shows no transaction. The owner relies on the dashboard or the emergency page to say what the hash means (section 9).
- **Card text comes from the assistant.** The `reason` field is written by the assistant and shown on the card. Read it as a claim, not a fact. The card's effects are decoded by pera.

## 9. Trust boundary

**Trusted** (the guarantees above assume these behave):

- **Privy.** Its TEE, its enforcement of authorization signatures and signer lists, and the identity tokens it issues.
- **The API process.** Its host, its environment (authorization key, app secret, database URL) and its npm dependencies.
- **Postgres.** It holds grant status, approval state and the daily usage (section 8.7).
- **The dashboard origin and the emergency origin, with every script they load.** They ask for the owner's signatures over bare hashes, and they add and remove pera's signer. A hostile script on either origin could have the owner sign something other than what the screen shows. Plan §5 and §6.2 require:
  - static hosting, separate from the API;
  - deploys only from CI, from tagged commits;
  - a CSP of `script-src 'self'` plus the frame and connect sources Privy needs;
  - no third-party scripts;
  - Privy allowed origins set to exactly these two origins.

  Both sites live in other repositories, so this repository cannot show that these hold. This repository's CI (`.github/workflows/ci.yml`) installs, typechecks, runs the custody check and runs the tests. It deploys nothing.
- **Stellar RPC and Horizon** (SDF's testnet endpoints by default) for chain state, ledger numbers and simulation. pera computes every hash from the XDR itself and checks signatures locally. Policy decisions still use simulation results and ledger numbers from these endpoints. The outcome of an `unknown` x402 payment comes from RPC `getEvents` and `getTransaction` alone: an RPC that invents a settlement makes the call `succeeded`; one that hides a settlement makes it `failed` (`x402_not_settled`) and releases its spend, so the daily cap counts that payment too low.
- **Circle Iris and the MessageTransmitterV2 contract** for the bridge. The contract checks the attestation on chain; the relayer checks the message against the row.

**Untrusted** (pera limits them):

- assistants, MCP clients and anyone holding a `pat_` token;
- every tool argument, reason and URL they send;
- x402 resource servers: their offers are checked, their fetches guarded, and their responses capped and marked untrusted;
- Soroswap's API: its transactions are decoded and checked for the owner as recipient, minimum output and slippage;
- the x402 facilitator, which sees one exact payment authorization;
- Base Sepolia RPC: the relayer simulates before sending and treats only a successful receipt or a used nonce as a mint.

## 10. What rests on the Day-1 gate

These claims rest on the gate in docs/gate-day1.md. The ones without evidence are **(not yet verified live)**.

| Claim | Gate step | Live |
|---|---|---|
| Without pera's signer, Privy refuses `raw_sign`, both with the app secret alone and with pera's authorization key. | 2 | verified |
| `addSigners` adds pera's key quorum, keeps the existing signer list, and needs the owner's browser session. | 3 | partly: Privy accepted the change and listed the signer; the browser's request was not captured |
| With pera's signer attached, `raw_sign` succeeds with no user session and yields a valid Stellar signature. | 4 | verified |
| After `removeSigners`, Privy refuses `raw_sign` at t+0, +60 s and +300 s. | 5 | verified |
| Privy refuses the identity token in `user_jwts`. | 6 | not yet |
| `useExportWallet` gives 32 or 64 bytes of hex, and the first 32 bytes produce the wallet's G address. | 7 | not yet |
