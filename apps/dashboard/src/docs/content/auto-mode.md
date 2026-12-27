Being asked every time gets tiring when the requests are small and alike. Auto mode lets the chain down for a while: the tools you pick run inside your caps without asking, until the time you set.

## Turning it on

On the [Auto mode](/auto) page you choose three things.

1. **For how long.** From 1 to 30 days.
2. **What may run without asking.** Any of pay, swap, bridge, contract call and sign.
3. **For which assistants.** The others keep asking.

Then you press **Unleash pera** and sign. Behind that button four things happen:

- pera writes your choices, your caps and your lists down as one document and computes its fingerprint.
- You sign a small transaction that puts this fingerprint on your Stellar account, under the name `pera.grant`.
- You let pera's key sign for your wallet. Until this moment it could not.
- pera checks both, and only then lets the chain down.

## What passes, and what still asks

A request passes only if **everything** below holds. If one thing does not, the request comes to you as usual.

- The tool and the assistant are among the ones you picked.
- It fits your rules of today and the rules you signed.
- Every coin that leaves has a cap.
- pera could simulate the transaction and understands every part of it.
- The money goes only to people, sites and contracts on your lists.
- The transaction ends within five minutes, and its fee is not unusually high.
- For a swap: the price may slip by at most 5%.
- The fingerprint on your account still matches, checked on the chain right before.

## Turning it off

It ends by itself at the time you set. To end it sooner, press **Pull it up now**. pera stops signing at that moment. Then you sign one more transaction that removes the record from your account, and pera's key comes off your wallet.

> When auto mode runs out by itself, pera stops using its key, but only you can take the key off your wallet. The Auto mode page offers it the next time you come by.

## Anyone can check it

The fingerprint on your account is public, and so are the rules behind it. Anyone can fetch them, compute the fingerprint again and compare:

```sh
curl https://<api>/v1/public/grants/<fingerprint>
```

This also means that your limits and lists are readable by anyone while auto mode is on. Your assistants' tokens are not in there, only fingerprints of them.

> Be careful with **sign**. A signed message moves no money, so no cap applies to it, and it never expires. Only let it run without asking if you know what the assistant signs.
