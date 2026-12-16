/**
 * pera's real API over the offline test kit (PGlite, fake Privy, FakeChain, fake Iris and Soroswap),
 * listening on 127.0.0.1, for the smoke test's own tests. With `pay`, a fake x402 resource answers as
 * pera's demo host, so a pay call opens a real approval card. Nothing here reaches a network.
 */
import { buildServer, createAuthenticators, createServices } from "@pera/api";
import { buildTestContext, TEST_DEMO_HOST, type TestContext, type TestOwner } from "@pera/api/testing";
import type { Resolver } from "@pera/x402";
import { startFakeX402, type FakeX402Config } from "@pera/x402/testing";
import { Config } from "@stellar/stellar-sdk";

export interface OfflinePera {
  /** http://127.0.0.1:<port> */
  apiUrl: string;
  /** A pat_ token for the owner's agent. */
  token: string;
  tc: TestContext;
  services: ReturnType<typeof createServices>;
  owner: TestOwner;
  /** The fake x402 resource as the demo host; null without `pay`. */
  payUrl: string | null;
  close(): Promise<void>;
}

const loopback: Resolver = async () => [{ address: "127.0.0.1", family: 4 }];

/**
 * The fake resource's offer window. pera keeps 60 s of it to submit (an ask card can only be signed
 * inside maxTimeoutSeconds − 60 s), so the fake's own default of 60 would leave the owner no time.
 */
const OFFER_WINDOW_SECONDS = 300;

export async function startOfflinePera(opts: { pay?: boolean; x402?: Partial<FakeX402Config> } = {}): Promise<OfflinePera> {
  const cleanup: Array<() => Promise<void> | void> = [];
  const close = async (): Promise<void> => {
    while (cleanup.length) await cleanup.pop()!();
  };
  try {
    const tc = await buildTestContext();
    cleanup.push(() => tc.close());
    const owner = await tc.createOwner({ usdc: "1000000000" });
    const { token } = await tc.createAgent(owner.userId, { name: "smoke test" });

    let payUrl: string | null = null;
    if (opts.pay) {
      // @x402/stellar builds the payment without passing allowHttp: the SDK's global flag lets it use the
      // fake's plain-http RPC. Reset on close.
      Config.setAllowHttp(true);
      cleanup.push(() => Config.setDefault());
      const fake = await startFakeX402({ latestLedger: tc.chain.currentLedger().sequence, maxTimeoutSeconds: OFFER_WINDOW_SECONDS, ...opts.x402 });
      cleanup.push(() => fake.close());
      const host = `${TEST_DEMO_HOST}:${fake.host.split(":")[1]}`;
      const payFetch = tc.usePayFetch({ allowHttpHost: host, transport: null, lookup: loopback });
      cleanup.push(() => payFetch.close());
      tc.ctx.x402Rpc = fake.rpcConfig;
      payUrl = `http://${host}/weather?city=Ankara`;
    }

    const services = createServices(tc.ctx);
    const app = await buildServer({ ctx: tc.ctx, services, auth: createAuthenticators(tc.ctx) });
    cleanup.push(async () => {
      // A long-poll still open (approval_status waits up to 50 s) would hold close() until it ends.
      app.server.closeAllConnections();
      await app.close();
    });
    await app.listen({ host: "127.0.0.1", port: 0 });
    const address = app.server.address();
    if (address === null || typeof address === "string") throw new Error("the offline API did not report a TCP port");
    return { apiUrl: `http://127.0.0.1:${address.port}`, token, tc, services, owner, payUrl, close };
  } catch (err) {
    await close();
    throw err;
  }
}
