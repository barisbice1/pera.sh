pera handles permission to move money, so it should be clear who can do what. This page is the short version. The full [threat model](https://github.com/barisbice1/pera.sh/blob/HEAD/docs/threat-model.md) is in the repository.

## Who holds what

| Who | Holds | Can | Cannot |
| --- | --- | --- | --- |
| You | The wallet's key, inside Privy's enclave | Sign anything, export the key, remove pera | |
| Your assistant | A `pat_` token | Ask | Sign, approve, change a rule, see a key |
| pera | One signing key of its own, and no Stellar key | Sign for your wallet, but only once you add its key for auto mode | Sign while its key is not on your wallet |
| pera's relayer | Some test ETH for fees on Base | Deliver a bridge transfer to the address fixed in it | Touch your money, or change where it goes |

No Stellar secret key exists anywhere in pera. A check that runs on every change to the code refuses to let one in.

## The honest part about auto mode

While auto mode is off, pera cannot sign for you. That does not depend on our code: its key is simply not on your wallet.

While auto mode is **on**, pera's key is on your wallet, and the key itself knows nothing about your caps. The caps are kept by pera's code, which checks every request before it signs. If somebody took over pera's server and its keys, they could sign more than your rules allow, for as long as the key stays on the wallet.

So keep auto mode short, keep little in the wallet, and take the key off when you are done.

## How your approval is protected

- The page computes what you are about to sign on its own and refuses if it differs from what the server sent.
- pera checks your signature against your address before it uses it.
- The dashboard gives pera a token that says who you are. It never sends the kind Privy would accept to sign for you.
- What the assistant writes is shown as its words. What moves is worked out by pera.

## What you trust

If you use pera, you rely on these to work as they say: Privy, which holds your key and enforces who may use it, pera's server and database, the web page you sign on, and the Stellar and Circle services pera reads from.

> Parts of this rest on how Privy behaves when a key is added and removed. We have built for that behaviour and written tests for it, and the live check is **not finished yet**. The list of open points is in [section 10 of the threat model](https://github.com/barisbice1/pera.sh/blob/HEAD/docs/threat-model.md#10-waiting-for-the-day-1-gate).

## What an assistant cannot do

There is a test for each thing an assistant must not be able to do. You can [read them](https://github.com/barisbice1/pera.sh/tree/HEAD/tests/cannot-do) and run them yourself: [Run it yourself](/docs/develop) says how.
