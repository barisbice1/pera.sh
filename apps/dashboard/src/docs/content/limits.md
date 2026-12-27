We would rather you read this here than find out yourself.

- **Testnet only.** pera does not work on the public Stellar network. A signature does not know which network it is for, so do not use a pera address to hold real funds.
- **Stellar does not enforce your caps.** pera does. The record on your account proves which limits you agreed to, it does not make the network keep them.
- **pera cannot take its own key off your wallet.** When auto mode runs out, pera stops using the key. Removing it takes you.
- **The daily cap relies on pera's database.** Somebody who could write to it could reset the day's count. The cap for one call, your lists and the end time would still hold, because they are checked against what you signed.
- **Signatures can outlive a stop.** Permissions for contracts and payments end within about ten minutes. Signed messages never do.
- **The rules of auto mode are public.** While it is on, anyone can read your limits, lists and bridge address.
- **Your wallet shows no transaction.** It signs a fingerprint, and the pera page is what tells you what it stands for. Make sure you are on the right page.
- **If Privy is down, nobody can sign**, neither you nor pera. After an export you no longer depend on it.
- **One server.** pera runs as a single process. If it stops, requests wait or run out of time. Nothing is signed in the meantime.
