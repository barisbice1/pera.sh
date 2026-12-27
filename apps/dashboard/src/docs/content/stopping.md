You should be able to stop pera at any time, also when pera itself is not there.

## From the dashboard

| You want to | Do this |
| --- | --- |
| Turn down one request | Open it and press **Reject**. |
| Silence one assistant | [Assistants](/assistants), then **Revoke**. Its next call is refused. |
| End auto mode | [Auto mode](/auto), then **Pull it up now**. |
| Close a door | Lower a cap or shorten a list in [Rules](/rules). It counts from the next request on. |

**Pull it up now** ends auto mode in pera first, before anything else can fail. The transaction you sign after that also makes every transaction that was signed but not yet sent invalid.

A few signatures can outlive the stop for a short time: a permission given to a contract or a payment is valid for up to about ten minutes after it was signed. A signed message is valid forever.

## If pera is down

If pera's server is not running, no assistant can ask for anything and nothing is signed automatically, because pera's key is used only there. Requests that were waiting run out of time.

## Leaving pera

The wallet is a normal Stellar account, and its key is yours.

1. End auto mode, so that pera's key is off the wallet.
2. Open [Wallet](/wallet) and choose **Export the key**. Privy shows it to you. pera never sees it.
3. Bring it into another Stellar wallet, or move the coins to a new account.

> Whoever has the exported key controls the wallet. After an export, it is safest to move the coins to a new account.

Privy gives the key as hexadecimal, while Stellar wallets expect one that starts with `S`. The steps to convert it on your own computer are in the [threat model](https://github.com/barisbice1/pera.sh/blob/HEAD/docs/threat-model.md). They have been tested with throwaway keys and not yet with a real export.
