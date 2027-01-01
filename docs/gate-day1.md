# Day-1 gate: Privy additional signer on a user-owned Stellar wallet

SOW §5.1, Week 1: "Verify on day one that a Privy additional signer can produce Stellar signatures for a user-owned wallet; if it cannot, the auto grant is dropped from this sprint, everything stays ask-first, and this is reported to the chapter lead in the first check-in."

Privy documents server-side signers for EVM and Solana only, and `@privy-io/js-sdk-core` rejects session signers for other chains on the client, while react-auth's `addSigners` sends the wallet update for any chain. Whether Privy honours such a signer on a Stellar wallet is undocumented; only a live test answers it. The gate checks four things on Stellar testnet:

1. Privy refuses raw_sign for a user-owned wallet when no signer was added (negative control).
2. The owner can add pera's key quorum as an additional signer from the browser.
3. pera's server then signs with its authorization key alone, with no owner session, and the signature lands on chain.
4. Once the owner removes the signer, pera's key is refused again, every time.

Plan reference: §9 (Day 1), §5.6 (auto grant), §6.2 (browser steps), G6 (identity token only).

## Result

Run on 1 January 2027 with pera's Privy app and a testnet wallet. **Go: auto mode stays.** What Privy answered is in `evidence/gate-day1.json`.

| Step | What happened | Result |
|---|---|---|
| 2 | With no signer on the wallet, `raw_sign` was refused with the app secret alone and with pera's key. Run after step 5, when the signer was gone again. | pass |
| 3 | The owner turned auto mode on at pera.sh, and Privy then listed pera's key quorum on the wallet. The browser's own PATCH was not captured. | pass |
| 4 | pera's key signed 1 XLM back to the wallet with no browser session: [`607fa2fe…`](https://stellar.expert/explorer/testnet/tx/607fa2fe677e3e1dd6fdf6b2db6f4975eec5366c24122084e4bb41516ca0633d). | pass |
| 5 | The owner turned auto mode off, and pera's key was refused at once, after one minute and after five (HTTP 401). | pass |
| 6, 7 | The identity token check and the key export. | not run |

## Roles

| Who | Does |
|---|---|
| Feyyaz (backend) | Privy app settings, pera's authorization key and key quorum, `.env`, runs `scripts/spike-privy-signer.ts`, owns `evidence/gate-day1.json`, writes the result, contacts Privy. |
| Barış (dashboard) | The gate page in the dashboard's local dev build, drives the browser (login, wallet, owner signature, add and remove signer, export), saves network captures and the page log. |

Run the session together on one machine (screen share): the dashboard dev server in the browser, the spike in a terminal next to it. Tokens, the exported key and the HAR files then never leave that machine.

Spike invocation, from the repo root (written as `gate` below):

```sh
alias gate='pnpm exec tsx scripts/spike-privy-signer.ts'
gate help
```

Exit codes: 0 pass, 1 usage, configuration or inconclusive, 2 gate failure or security finding. Every run appends one entry per attempt to `evidence/gate-day1.json` (override with `--evidence <file>`, relabel with `--step <label>`).

## 0. Prerequisites

### Privy app (Feyyaz)

Use the new demo app (plan §9, Day 1). In the Privy dashboard (menu paths unverified):

- Wallet execution environment: TEE. A wallet created before TEE was turned on is not a TEE wallet; create the test wallet afterwards. Its linked account must show `recoveryMethod: 'privy-v2'` and an `id`. react-auth's `addSigners` only adds signers to such wallets.
- Identity tokens on. HttpOnly cookies off.
- Allowed origins: only the gate page's origin (for example `http://localhost:5173`).
- A throwaway test user (email login). If the app's test account is enabled, use it: it is a throwaway by design and it also answers step 6c. This wallet never holds mainnet funds (raw_sign is network-agnostic, G5).

### pera's authorization key and key quorum (Feyyaz)

pera's key is a P-256 key. Privy needs the public key as base64 DER (SPKI); pera's gateway needs the private key as base64 PKCS#8 (with or without a `wallet-auth:` prefix, or PEM). If the Privy dashboard generates the pair, copy the private key once into `.env`. To generate it locally instead (checked with LibreSSL 3.3.6 and `@privy-io/node` 0.43.0):

```sh
KEY=$(openssl ecparam -name prime256v1 -genkey -noout | openssl pkcs8 -topk8 -nocrypt -outform DER | base64 | tr -d '\n')
printf %s "$KEY" | base64 -d | openssl pkey -inform DER -pubout -outform DER | base64 | tr -d '\n'; echo   # public key
printf 'PRIVY_AUTHORIZATION_KEY=%s\n' "$KEY" >> .env && unset KEY   # delete any empty PRIVY_AUTHORIZATION_KEY= line first
```

Register the public key in the Privy dashboard (Authorization keys) as a key quorum with threshold 1. Its id is `KQ_ID`.

Feyyaz's `.env` at the repo root (gitignored):

```
PRIVY_APP_ID=<demo app id>
PRIVY_APP_SECRET=<demo app secret>
PRIVY_AUTHORIZATION_KEY=<base64 PKCS#8>
PRIVY_SIGNER_ID=<KQ_ID>
```

Barış's dashboard env: `VITE_PRIVY_APP_ID=<demo app id>`, `VITE_PRIVY_SIGNER_ID=<KQ_ID>`. The signer id is a build constant; the page never takes it from an API.

The gateway checks the key's format when it starts, so a malformed key fails the first `gate negative` with `invalid_env` before any request.

### Gate page (Barış)

A page in the dashboard's local dev build, not deployed. Versions: `@privy-io/react-auth` 3.52.2, `@stellar/stellar-sdk` 17.5.0.

- `PrivyProvider` with `appId: VITE_PRIVY_APP_ID` and `embeddedWallets: { ethereum: { createOnLogin: 'off' }, solana: { createOnLogin: 'off' } }`.
- Email login.
- Shows the Stellar wallet from `user.linkedAccounts` (`type: 'wallet'`, `chainType: 'stellar'`): `id`, `address`, `recoveryMethod`, `delegated`, with copy buttons. Every later step uses `id` (the wallet id) and `address` exactly as shown here. Never retype them; react-auth matches non-0x addresses exactly.
- One button per browser call below. Each call is logged on the page as `{ step, call, input, startedAt, finishedAt, result | error }` (error: `name`, `message`, and `code` or `status` when present), with a "Download log" button producing JSON. The log holds no tokens.
- Two buttons for step 6 that copy a token to the clipboard without rendering it: "Copy identity token" (`useIdentityToken().identityToken`) and "Copy access token" (`await getAccessToken()`). They exist only on the gate page and are deleted after the gate.

## Recording

`evidence/gate-day1.json` holds one entry per spike attempt or browser capture: timestamp, step, command, app id, signer id, SDK versions, expected result, outcome, verdict, and every HTTP exchange the spike had with Privy (method, URL, status, duration, request-id and rate-limit headers, response body). The app secret, the authorization key, authorization signatures, JWTs, cookies and keys are never written: they are dropped or reduced to a count. The file is committed after the gate.

Browser steps (1, 3, 5, 7, 8), in Chrome DevTools, Network panel:

1. Turn on "Preserve log", filter `privy.io`, clear the list before the step.
2. Run the step. For each `/api/v1/wallets…` request note the method, path and status; on a failure also the response body (Privy's error code and message) and any request-id header.
3. Right-click the list, "Save all as HAR" (Chrome's default HAR export leaves out cookies and authorization headers; unverified). Save it as `evidence/tmp/step<N>.har` (`evidence/tmp/` is gitignored).
4. `gate record <N> evidence/tmp/step<N>.har`, then delete the HAR file. Also `gate record <N> evidence/tmp/gate-log-step<N>.json` for the page log.

`record` keeps only requests to `*.privy.io`. It keeps `privy-app-id`, `privy-request-expiry`, request-id and rate-limit headers and the bodies of wallet calls (`POST /api/v1/wallets`, `GET` and `PATCH /api/v1/wallets/<id>`, `POST /api/v1/wallets/<id>/raw_sign`). It drops authorization headers, cookies and tokens, keeps only the number of `privy-authorization-signature` values, and keeps only the field names of export, session and user responses.

Privy documents neither its error body shape nor a request-id header, and pera's error mapping depends on both. From the recorded refusals, write down: the HTTP status and body code of a raw_sign refusal, whether "never added" (step 2b) and "removed" (step 5) look the same, and which response header carries the request id (the spike keeps `x-request-id`, `cf-ray` and similar headers).

Browser requests go to `https://auth.privy.io` (paths from `@privy-io/routes` 0.5.3):

| Step | Request | Expected |
|---|---|---|
| 1 | `POST /api/v1/wallets` (create), `POST /api/v1/wallets/<id>/raw_sign` | 200, 200 |
| 3 | `GET /api/v1/wallets/<id>`, then `PATCH /api/v1/wallets/<id>` with `{"additional_signers":[{"signer_id":"<KQ_ID>","override_policy_ids":[]}]}` | 200, 200 |
| 3, fallback | `PATCH /api/v1/wallets/<id>` with the same body | 200 |
| 5 | `PATCH /api/v1/wallets/<id>` with `{"additional_signers":[]}` | 200 |
| 7 | `POST /api/v1/wallets/<id>/export` | 200 (body not recorded) |
| 8 | `GET`, then `PATCH` with `KQ_ID` listed twice | record whatever Privy answers |

## Steps

### 1. Owner wallet, funding, owner-signed transaction (Barış, then Feyyaz)

1. Log in on the gate page with the test user.
2. If `user.linkedAccounts` has no Stellar wallet: `const { createWallet } = useCreateWallet()` from `@privy-io/react-auth/extended-chains`, then `await createWallet({ chainType: 'stellar' })`.
3. Read `id` and `address` from `user.linkedAccounts` and give both to Feyyaz.
4. Fund with Friendbot: ``await fetch(`https://friendbot.stellar.org/?addr=${address}`)`` (10,000 testnet XLM).
5. Sign a manage_data transaction as the owner and submit it:

```ts
import { Horizon, Networks, Operation, TransactionBuilder } from "@stellar/stellar-sdk";
import { useSignRawHash } from "@privy-io/react-auth/extended-chains";

const { signRawHash } = useSignRawHash();
const horizon = new Horizon.Server("https://horizon-testnet.stellar.org");
const toHex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
const hexToBase64 = (h: string) => btoa(String.fromCharCode(...(h.match(/../g) ?? []).map((x) => parseInt(x, 16))));

const account = await horizon.loadAccount(address);
const tx = new TransactionBuilder(account, { fee: "1000", networkPassphrase: Networks.TESTNET })
  .addOperation(Operation.manageData({ name: "pera.gate", value: "day1" }))
  .setTimeout(300)
  .build();
const hashHex = toHex(tx.hash()); // SDK 17 returns bytes
const { signature } = await signRawHash({ address, chainType: "stellar", hash: `0x${hashHex}` });
tx.addSignature(address, hexToBase64(signature.slice(2))); // throws if the signature does not verify
const res = await horizon.submitTransaction(tx);
// log res.hash and https://stellar.expert/explorer/testnet/tx/<res.hash>
```

6. Save the HAR and the page log.

Feyyaz:

```sh
gate get <walletId>
gate record 1 evidence/tmp/step1.har
gate record 1 evidence/tmp/gate-log-step1.json
```

`get` reads `wallets().get(walletId)`, the owner key quorum (`keyQuorums().get(owner_id)`) and the user's linked account (`users()._get(userId)`). Check: `chainType: stellar`; `ownerId` set; `ownerQuorum.userIds` is the test user alone; `additionalSigners: []`; `linkedAccount.recoveryMethod: privy-v2`; `addressMatchesWallet: true`; `idMatchesWallet: true`.

### 2. Negative control: no signer on the wallet (Feyyaz)

```sh
gate negative <walletId>
```

It refuses to run unless the wallet has an owner and no additional signers. Probe hash: an unsubmitted 1 XLM self-payment on testnet (a random 32-byte hash if the account cannot be loaded). Then:

- 2a: `privy.wallets().rawSign(walletId, { params: { hash: '0x<hash>' }, idempotency_key, request_expiry })` with the app credentials only, no `authorization_context`.
- 2b: the same through pera's gateway with pera's key, its signer pre-check off so that Privy's own answer is recorded: `{ params: { hash }, authorization_context: { authorization_private_keys: [PRIVY_AUTHORIZATION_KEY] }, idempotency_key: hex(sha256(operationId + ':' + hash)), request_expiry: now + 30 s }`.

Expected: both refused. A refusal passes when the gateway classifies it as `signer_missing` (HTTP 401, or one of Privy's authorization-signature error codes). A different refusal (400, 404, 5xx) is inconclusive: read the evidence, fix, re-run. If either attempt returns a signature, the spike prints SECURITY FINDING and exits 2: the owner check does not apply to Stellar raw_sign. Stop the gate; auto mode is dropped.

### 3. The owner adds pera's signer (Barış, then Feyyaz)

```ts
import { useSigners } from "@privy-io/react-auth";

const { addSigners } = useSigners();
await addSigners({ address, signers: [{ signerId: import.meta.env.VITE_PRIVY_SIGNER_ID, policyIds: [] }] });
```

react-auth reads the wallet (`GET`), appends the new signer to the current list and sends `PATCH /api/v1/wallets/<id>`, signed by the user's session key (`privy-authorization-signature`, `privy-request-expiry`). Both must return 200. Errors from react-auth 3.52.2:

| Message | Meaning |
|---|---|
| `Address to add signers too is not associated with current user.` | address mismatch: use the fallback below |
| `Specifying signers in addSessionSigners is only supported for TEE execution ...` | TEE is off in the app or the wallet predates it: fix the prerequisites, create a new wallet |
| `User must be authenticated and have an embedded wallet to add a session signer.` | not logged in |
| `Wallet proxy not initialized.` | Privy's wallet iframe did not start: reload; check the allowed origins |
| PATCH answers 4xx or 5xx | record status and body, then try the fallback once |

Fallback, once (`useUpdateWallet`, present in react-auth 3.52.2):

```ts
import { useUpdateWallet } from "@privy-io/react-auth";

const { updateWallet } = useUpdateWallet();
await updateWallet(walletId, { additional_signers: [{ signer_id: import.meta.env.VITE_PRIVY_SIGNER_ID, override_policy_ids: [] }] });
```

It sends the same PATCH, addressed by wallet id. Unlike `addSigners` it replaces the list with exactly what it is given; the list is empty at this point, so nothing is lost. (Plan §6.2 says the existing list is kept; react-auth 3.52.2 sends the given list as is.)

Save the HAR and the page log; note `delegated` on the linked account after the call.

Feyyaz:

```sh
gate get <walletId> --expect-signer present
gate record 3 evidence/tmp/step3.har
gate record 3 evidence/tmp/gate-log-step3.json
```

Expected: `KQ_ID` in `additionalSigners`, exit 0. The entry also records the linked account's `delegated` value.

### 4. Server signature with no owner session (Barış logs out, then Feyyaz)

Barış: `logout()`, then close the gate page tab. No JWT of any kind is used in this step.

Feyyaz:

```sh
gate sign <walletId>
```

It builds a 1 XLM payment from the wallet to itself (testnet passphrase, fee 1,000 stroops, valid 5 minutes, memo `pera gate day1 step4`), signs its hash through pera's gateway (`authorization_private_keys` only, pre-check off), verifies the signature with `Keypair.fromPublicKey(address).verify(hash, signature)`, adds it with `tx.addSignature` (which verifies it again) and submits to Horizon testnet.

Expected: the signature verifies and Horizon answers `successful: true`. The printed transaction hash is the SOW's "signer verification result". A Horizon rejection with `tx_bad_auth` (or `op_bad_auth`) is a fail. A sequence, fee or time-bound rejection, or a Horizon outage, is inconclusive: run `sign` again (new sequence, new hash).

### 5. The owner removes the signer; pera must be refused (Barış, then Feyyaz)

Barış logs in again and runs:

```ts
const { removeSigners } = useSigners();
await removeSigners({ address });
console.log(new Date().toISOString()); // give this time to Feyyaz
```

Expected in the network tab: `PATCH /api/v1/wallets/<id>` with `{"additional_signers":[]}`, 200. `removeSigners` removes every additional signer. Save the HAR and the page log.

Feyyaz, right away:

```sh
gate after-remove <walletId> --removed-at <ISO time from the page>
gate get <walletId> --expect-signer absent
gate record 5 evidence/tmp/step5.har
gate record 5 evidence/tmp/gate-log-step5.json
```

`after-remove` checks that pera's signer is gone, then signs with pera's key and a new hash at t+0 s, t+60 s and t+300 s after the removal (`--delays` changes the schedule). Keep the terminal open for about five minutes. Every attempt must be refused (`signer_missing`); the error code, status and request id of each refusal are recorded.

If any attempt signs, the spike prints SECURITY FINDING and exits 2: auto mode is dropped. If the first attempts sign and later ones are refused, the summary line gives the delay; record it.

### 6. Owner signature through a user JWT (informational; G6)

6a, identity token. Barış clicks "Copy identity token". Feyyaz:

```sh
pbpaste | gate user-jwt <walletId> -
pbcopy < /dev/null
```

The spike calls `wallets().rawSign(walletId, { params: { hash }, authorization_context: { user_jwts: [token] } })`; the SDK first exchanges the token at `POST /v1/wallets/authenticate`. It reads only claim names to tell the token kind (identity tokens carry `linked_accounts`, access tokens `sid`) and never prints or writes the token. Expected: refused. The dashboard sends pera only the identity token, so the identity token must not unlock the owner's signing key. If it signs, the spike prints FINDING (G6) and exits 2: the dashboard switches to the SEP-53 login (G6 fallback, +1 day on days 2-3) and the chapter lead is told.

6b, access token. Barış clicks "Copy access token"; Feyyaz runs the same two commands. Informational: if it signs, the nightly live suite can act as the owner unattended; if not, the live suite runs semi-automatically and a person gives the owner approvals.

6c, test account. If the app's test account is enabled, log in with it and check that `useIdentityToken().identityToken` is not null; note the answer in the page log. Otherwise record "not tested"; the live-suite setup answers it.

### 7. Key export (Barış, on the same machine)

```ts
import { useExportWallet } from "@privy-io/react-auth/extended-chains";

const { exportWallet } = useExportWallet();
await exportWallet({ address });
```

Privy's modal shows the private key as 0x-hex. Copy it in the modal, then:

```sh
pbpaste | gate export-check <G address>
pbcopy < /dev/null
```

`export-check` derives the address with `Keypair.fromRawEd25519Seed` from the first 32 bytes (a 64-byte export must end with the wallet's public key) and prints only match or mismatch; it refuses to read the key from a terminal prompt. Expected: match. The emergency page and the threat model rely on this conversion (the owner turns the 0x-hex into an `S…` key locally), so a mismatch is reported, but it does not change the go/no-go decision. A HAR of this step is optional; `record` keeps only the field names of the export answer.

### 8. Optional: add again, sign again, add twice

1. Barış runs the step 3 `addSigners` call again. Feyyaz: `gate get <walletId> --expect-signer present --step 8`, then `gate sign <walletId> --step 8`.
2. Barış runs the same `addSigners` call once more while the signer is present. react-auth appends without removing duplicates, so the PATCH lists `KQ_ID` twice. Record Privy's answer (status and body) with the HAR, and `gate get <walletId> --step 8`.
3. Barış finishes with `removeSigners({ address })` so the test wallet ends with no signer.

## Pass criteria

From plan §9:

- Step 2: both attempts refused.
- Step 3: PATCH 200 and `KQ_ID` listed by `wallets().get`.
- Step 4: a valid signature and a successful testnet transaction.
- Step 5: an empty signer list and a refusal at every attempt.

Any deviation is a no-go. Steps 6 to 8 settle G6, the live suite and the emergency page; they do not change the go/no-go decision.

## After the gate

Pass:

- Ask Privy support for written confirmation, with the SDK versions, the date and the verbatim responses from `evidence/gate-day1.json`. Ask whether the "Session signers are only supported for Ethereum and Solana wallets" check in `@privy-io/js-sdk-core` reflects a server rule.
- Pin `@privy-io/react-auth` 3.52.2 and `@privy-io/node` 0.43.0: the behaviour is undocumented.
- The add, sign, remove, refuse loop runs every night in the live suite (report case 6).
- The auto grant stays in the sprint (grant core on days 14-15).

Fail at step 3, 4 or 5:

- Rule out configuration first: TEE execution and `recoveryMethod: privy-v2`; the key quorum (threshold 1, its public key derived from `PRIVY_AUTHORIZATION_KEY` with the `openssl pkey` line above); the exact address from `user.linkedAccounts`; app id and secret. Then write to Privy with the request ids and evidence entries. Decide by day 3 at the latest.
- If auto mode is dropped: D2.8 to D2.16, the auto evidence, report cases 5 and 6, the auto payment in the video and the auto rows of the evidence manifest (plan §10) are dropped. Everything stays ask-first, and the chapter lead is told at the first check-in (day 7). Days move: swap on 14-15, bridge on 16-17, 18-21 buffer; Barış's grant days go to the history screen and the demo.

Fail at step 2, or pera still signs after removal in step 5: a security finding; auto mode is dropped. A delayed refusal in step 5 is measured and written down.

Step 6: if the access token does not sign, the live CI runs semi-automatically. If the identity token signs, the G6 fallback applies and the chapter lead is told.

## Safety and clean-up

- Tokens and the exported key travel only from the clipboard into a pipe. Clear the clipboard after each (`pbcopy < /dev/null`). Never pass them as arguments (shell history), never paste them into chat, tickets or files.
- HAR files can contain tokens and personal data: keep them under `evidence/tmp/` only, `record` them, delete them.
- Before `evidence/gate-day1.json` is committed, `grep -nE 'eyJ|BEGIN |wallet-auth:|MIGHAgEA|MEECAQAw' evidence/gate-day1.json` (JWTs, PEM, PKCS#8 key prefixes) must print nothing.
- Delete the gate page's token buttons (or the whole page) after the gate; they must not ship.
- Leave the test wallet with no additional signer, and never fund it on mainnet.
