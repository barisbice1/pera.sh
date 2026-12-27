A request that fits your rules waits for you. Until you sign, nothing has been sent and nothing has left your wallet.

## What the page tells you

- **What it asks to do**, in one sentence, such as "Pay 0.01 USDC to weather.example".
- **Its reason, word for word.** The assistant wrote this. Read it as a claim, not as a fact.
- **What leaves your wallet and where it goes.** pera works this out itself, from the transaction, and does not take the assistant's word for it.
- **Why you are asked**, which is the first thing that kept the request from passing on its own.

"Everything pera found in it" opens the full list: contracts, addresses, fees and the lowest amount a swap may return.

## Signing

When you press **Approve and sign**, pera builds the transaction again with fresh numbers and checks it against your rules once more. Then your browser asks your wallet for the signature.

Before it does, the page works out for itself what is about to be signed and compares it with what pera sent. If the two differ, it refuses to sign and tells you.

If the numbers got worse while you were reading, for example because a price moved, the request does not go through on the old signature. You see the new version and decide again.

A bridge takes two signatures, one after the other: the first lets the bridge take the amount, the second sends it.

## Time and numbers

- A request waits **30 minutes** and then goes away by itself. The assistant can ask again.
- Once you start signing you have up to 10 minutes.
- At most **10 requests** can wait at the same time. The eleventh is turned back.
- You sign one request at a time.

## Rejecting

Rejecting is final for that request. The assistant is told that you said no. Nothing was signed, and nothing counts towards your caps.

## What became of it

| You see | It means |
| --- | --- |
| You approved it | You signed, and the network accepted it. |
| Sent, not confirmed yet | A bridge left Stellar and is on its way to Base. |
| Ran out of time | Nobody signed within 30 minutes. |
| Turned back by your rules | It broke a rule, either at once or when pera checked it again. |
| Did not go through | It failed, and the reason is written next to it. |
| Outcome not known yet | It was sent and no answer came back. pera keeps looking, and counts it as spent until it knows. |
