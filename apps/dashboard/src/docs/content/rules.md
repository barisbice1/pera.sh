Your rules decide which requests may reach you at all. They hold in every mode: auto mode can never pass something your rules turn back.

## Caps

For each coin you set two numbers: the most that may leave in **one call**, and the most in any **24 hours**. The 24 hours roll with the clock, they do not start again at midnight.

| Out of the box | One call | 24 hours |
| --- | --- | --- |
| USDC | 1 | 5 |
| XLM | 10 | 100 |

Everything that leaves counts: transfers, the amounts you allow a contract to take, and network fees, which are paid in XLM. A request whose outcome is not known yet counts as spent. A request you rejected does not.

A coin **without** a cap is not free to go. Nothing that moves it ever passes on its own, you are always asked.

## Lists

An empty list allows nothing.

- **Websites it may pay.** `api.example.com` allows exactly that site. `*.example.com` allows every site under it, but not `example.com` itself.
- **People it may pay.** Stellar addresses that may receive a payment, whatever site the link is on. One of the two lists is enough for a payment to go ahead.
- **Contracts it may call.** Any other contract is turned back before pera even looks at the call.

## The bridge address

USDC sent to Base can only arrive at one address, and you sign for that address yourself. Until you do, the bridge is closed. An assistant can neither set nor change it.

## What is never signed

Some things are turned back whatever your rules say, so that you cannot be talked into them:

- changing who can sign for your account, or merging it into another one,
- anything on a network other than the Stellar testnet,
- a transaction that starts from an account that is not yours,
- a swap that pays out to anybody but you,
- touching the record of your auto mode, or signing a message that pretends to be one of pera's own.

Every rule has a short code, which an assistant gets with the refusal. They are all in [Rule codes](/docs/rule-codes).

## When a change counts

Saved rules count from the next request on. If auto mode is on, it keeps the rules you signed for it, and a request has to fit **both** sets. So making a rule stricter works at once, and making it looser works after you start auto mode again.
