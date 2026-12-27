You need an email address and an assistant that speaks MCP. Everything here is free and happens on the Stellar testnet.

## 1. Open your wallet

Open [pera](/home) and sign in with your email. If you are new, pera makes you a Stellar testnet account that only you can sign for.

## 2. Put test coins in it

Go to [Wallet](/wallet) and follow the three steps on the page.

1. **Get XLM.** Stellar's Friendbot fills the account. XLM pays the network's fees.
2. **Accept USDC.** A Stellar account has to agree once to hold a coin. You sign for it, and that is your first signature with pera.
3. **Get USDC.** Circle's faucet gives test USDC for free. Choose Stellar and paste your address.

## 3. Connect an assistant

Go to [Assistants](/assistants), choose yours and copy what the page shows. For Claude Code it is one line:

```sh
claude mcp add --transport http --scope user pera https://<api>/mcp --header "Authorization: Bearer pat_…"
```

The page fills in the real address and token for you. The token is shown once. The other assistants are in [Connect an assistant](/docs/assistants).

## 4. Ask it for something

The dashboard gives you a first sentence to try. It asks the assistant to pay one of our own test links, which costs a fraction of a test cent:

```text
Pay this URL: <the link the dashboard shows>
```

The assistant calls `pay`, and pera answers that you have to approve it first. A boat appears in the [harbour](/home).

## 5. Read it and sign

Open the request. The page shows what leaves your wallet, where it goes and the reason the assistant gave. Sign it, and the assistant gets what it paid for. Reject it, and nothing happens.

> If the assistant says the request was denied, your rules turned it back. [Activity](/activity) names the rule, and [Rules](/rules) is where you change it.

## Where to go from here

- Raise or lower your caps, and add the sites you want it to pay: [Rules and caps](/docs/rules).
- Let small things pass without asking for a few days: [Auto mode](/docs/auto-mode).
- See everything an assistant can ask for: [Tools](/docs/tools).
