# @pera/resource-server

pera's demo x402 resource (plan D2.7), on Stellar testnet only. The `pay` tool pays it in the demo, and
its host is in the default `payDomains` (`DEMO_RESOURCE_URL` in the API's environment).

| Route | |
| --- | --- |
| `GET /api/stellar/weather` | Live Istanbul weather from Open-Meteo, behind an x402 paywall |
| `GET /health` | Open: service, network, payee, asset, price, facilitator, routes |

An unpaid `GET /api/stellar/weather` gets `402` with one offer in its `PAYMENT-REQUIRED` header
(x402 v2):

| Field | Value |
| --- | --- |
| `scheme` | `exact` |
| `network` | `stellar:testnet` |
| `asset` | Circle's testnet USDC SAC, `CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA` |
| `amount` | `WEATHER_PRICE_USDC` in stroops (default 0.001 USDC = `10000`) |
| `payTo` | `MERCHANT_STELLAR_ADDRESS` |
| `maxTimeoutSeconds` | `300`, the longest window pera pays |
| `extra.areFeesSponsored` | as the facilitator reports it (x402.org: `true`) |

That is the one kind of offer pera's policy lets `pay` sign (rule 1): any other scheme, network or
asset, or a window over 300 s, is denied (`x402_offer_unsupported`) and never signed.

## No key here

The server holds no key, creates no wallet and signs nothing. The payer (pera's owner, through Privy)
signs one Soroban authorization of `transfer(owner, payTo, amount)`; the facilitator verifies it,
submits it and pays the network fee. The merchant is a plain address: it receives the USDC and needs a
USDC trustline, or every settlement fails. The server checks the trustline on Horizon at start and logs
an error when it is missing.

## Environment

| Variable | Required | Default | |
| --- | --- | --- | --- |
| `MERCHANT_STELLAR_ADDRESS` | yes | | Testnet account (`G…`) that receives the payments. |
| `X402_FACILITATOR_URL` | no | `https://www.x402.org/facilitator` | Must support `exact` on `stellar:testnet`; https in production. |
| `WEATHER_PRICE_USDC` | no | `0.001` | Price of the weather route, at most 7 decimals. |
| `RESOURCE_SERVER_PORT` | no | | Port to listen on; wins over `PORT`. |
| `PORT` | no | `4021` | Read from the process environment only (Dokploy sets it). |
| `HOST` | no | `0.0.0.0` | |
| `NODE_ENV` | no | `development` | |
| `LOG_LEVEL` | no | `info` | |

The process environment wins; the repo `.env` fills only what it leaves unset (empty values count as
unset). Only the variables above are read from that file: a `.env` shared with the API also holds the
API's secrets, and none of them enters this process. The shared file's `PORT` is the API's, so it is
ignored here.

Locally, point the API at it with `DEMO_RESOURCE_URL=http://demo.localhost:4021/api/stellar/weather`
and `ALLOW_HTTP_PAY=1` (`demo.localhost` resolves to loopback).

## Running

```sh
pnpm --filter @pera/resource-server dev     # tsx watch src/index.ts
pnpm --filter @pera/resource-server start   # tsx src/index.ts
```

## Facilitator failures

The x402 middleware asks the facilitator for its supported kinds when the app starts.

- A facilitator that answers without `exact` on `stellar:testnet` is a fatal start-up error:
  `@x402/core` exits the process.
- A facilitator that cannot be reached is retried on every paid request. Until it answers, the weather
  route returns `500` and serves nothing; `/health` keeps answering.

A handler failure (Open-Meteo down: `502`) cancels the settlement, so the payer is not charged. A failed
settlement returns `402` and no weather.

## Tests

Offline: `pnpm vitest run apps/resource-server`. `src/app.test.ts` runs the app on port 0 with a fake
facilitator (unpaid 402 and its offer, paid round trip, upstream failure, refused payments) and once
over HTTP against a loopback facilitator through `X402_FACILITATOR_URL`. No test reaches Open-Meteo,
Horizon or a real facilitator.
