/**
 * The seeded scenario, driven through the real API the way the dashboard and an assistant drive it:
 * a first login, Friendbot, the owner's USDC trustline, the faucet's USDC, the default policy saved,
 * two agent tokens, a registered bridge destination, a few assistant calls in the history (two
 * denied, one approved and succeeded), and two cards waiting for the owner: a pay card and a two-step
 * bridge card. The kit clock moves a second between steps, so every row has its own timestamp.
 */
import { TEST_DEMO_CONTRACT_ID, TEST_DEMO_RESOURCE_URL, type TestContext } from "@pera/api/testing";
import type { MockClient, ToolCallAnswer } from "./client";
import { STRANGER_CONTRACT_ID } from "./contracts";
import type { ApprovalView, BridgeDestinationChallenge, CreatedAgentToken, PolicyView, PrepareResult, UnsignedOwnerTx } from "./internals";
import type { MockWorld } from "./world";

/** The EVM address the seeded owner registered for bridge output (Base Sepolia). */
export const SEED_BRIDGE_DESTINATION = `0x${"ba5e".repeat(10)}`;
/** What Circle's testnet faucet gives per request: 20 USDC (plan 5.1), in stroops. */
export const SEED_USDC_STROOPS = "200000000";
/** pera's demo x402 resource as the pay card shows it. */
export const SEED_PAY_URL = `${TEST_DEMO_RESOURCE_URL}?city=Ankara`;
/** A host on no pay list: pay to it is denied before any request leaves pera. */
export const SEED_DENIED_PAY_URL = "https://prices.unlisted.example/latest";
/** Kit time between seed steps. */
export const SEED_STEP_MS = 1_000;

export interface SeededOwner {
  userId: string;
  privyUserId: string;
  /** A fake kit identity token (FakePrivyGateway), the dashboard's Bearer token in the mock. */
  identityToken: string;
  address: string;
  privyWalletId: string;
  /** The owner's signature over a 32-byte hash (hex), as Privy's signRawHash returns it: 0x + 128 hex. */
  sign(hashHex: string): string;
}

export interface SeededAgent {
  id: string;
  name: string;
  /** pat_ token (the kit's own; it works only against this mock). */
  token: string;
}

export interface Seeded {
  owner: SeededOwner;
  /** [0] "Claude Code", [1] "Hermes". */
  agents: SeededAgent[];
  bridgeDestination: string;
  /** Approval ids of the cards left waiting for the owner. */
  cards: { pay: string; bridge: string };
  /** Operation ids in the history. */
  history: { succeeded: string; deniedWrite: string; deniedPay: string };
}

type ToolStatus = { status: string; approval_id?: string; operation_id?: string; rule?: string };

function toolStatus(answer: ToolCallAnswer, what: string, expected: string): ToolStatus {
  const r = answer.result as ToolStatus | null;
  if (!r || r.status !== expected) throw new Error(`seed: ${what} answered ${JSON.stringify(answer.result ?? answer.rpcError)}, expected ${expected}`);
  return r;
}

/** A Privy user with a Stellar wallet, known to Privy only: the dashboard's state right after its first login. */
export function newPrivyOwner(tc: TestContext): Omit<SeededOwner, "userId"> {
  const privyUserId = tc.privy.addUser();
  const wallet = tc.privy.createWallet(privyUserId);
  return {
    privyUserId,
    identityToken: tc.privy.issueIdentityToken(privyUserId),
    address: wallet.address,
    privyWalletId: wallet.id,
    sign: (hashHex: string) => `0x${tc.privy.ownerSign(wallet.id, hashHex)}`,
  };
}

export interface ApproveOptions {
  /** Example name; each request gets it with its step ("payPrepare", "bridgeSignatures2"). */
  label?: string;
  /** Runs between the requests: the seed moves the kit clock so each step's rows get their own timestamp. */
  between?: () => void;
}

/**
 * Approves a card as the dashboard does: prepare, sign every signing request, send the signatures; a
 * multi-step card asks again for its next step (next: true) until it is decided.
 */
export async function approveCard(client: MockClient, owner: Pick<SeededOwner, "identityToken" | "sign">, approvalId: string, opts: ApproveOptions = {}): Promise<ApprovalView> {
  const { label, between = () => undefined } = opts;
  const token = owner.identityToken;
  const params = { id: approvalId };
  let step = 0;
  const named = (what: string) => (label === undefined ? {} : { label: `${label}${what}${step > 1 ? step : ""}` });
  let view: ApprovalView & { next?: boolean };
  step += 1;
  const prepared = await client.request<PrepareResult>("POST", "/v1/approvals/:id/prepare", { params, token, expect: 200, ...named("Prepare") });
  if (prepared.body.refreshed) throw new Error(`seed: approval ${approvalId} was refreshed instead of prepared (${prepared.body.approval.status})`);
  view = prepared.body.approval;
  for (let rounds = 0; rounds < 8; rounds++) {
    between();
    if (view.status === "pending") {
      // The next step must be built again (plan 5.5): prepare once more.
      step += 1;
      const again = await client.request<PrepareResult>("POST", "/v1/approvals/:id/prepare", { params, token, expect: 200, ...named("Prepare") });
      view = again.body.approval;
      continue;
    }
    if (view.status !== "awaiting_signature") return view;
    const signatures = view.signingRequests.map((r) => owner.sign(r.hashHex));
    const sent = await client.request<ApprovalView & { next: boolean }>("POST", "/v1/approvals/:id/signatures", { params, token, body: { signatures }, expect: 200, ...named("Signatures") });
    view = sent.body;
    if (view.next) step += 1;
  }
  throw new Error(`seed: approval ${approvalId} did not settle (${view.status})`);
}

/** First login → Friendbot → USDC trustline (the owner's first transaction) → faucet USDC → default policy saved. */
export async function onboardOwner(world: MockWorld, owner: Omit<SeededOwner, "userId">): Promise<SeededOwner> {
  const { client, tc } = world;
  const token = owner.identityToken;
  const tick = () => tc.clock.advance(SEED_STEP_MS);

  const boot = await client.request<{ userId: string; walletCreated: boolean }>("POST", "/v1/me/bootstrap", { token, expect: 200, label: "firstLogin" });
  tick();
  await client.request("POST", "/v1/wallet/fund", { token, expect: 200, label: "friendbot" });
  tick();
  const trustline = await client.request<UnsignedOwnerTx>("POST", "/v1/owner-tx/trustline", { token, expect: 200, label: "usdcTrustline" });
  await client.request("POST", "/v1/owner-tx/submit", {
    token,
    body: { xdr: trustline.body.xdr, signature: owner.sign(trustline.body.hashHex) },
    expect: 200,
    label: "trustline",
  });
  tick();
  // Circle's faucet (faucet.circle.com) is not part of the API; the kit plays it.
  tc.chain.setTrustline(owner.address, "USDC", { balance: SEED_USDC_STROOPS });

  const current = await client.request<PolicyView>("GET", "/v1/policy", { token, expect: 200, label: "deploymentDefault" });
  const { bridgeDestination: _fromTheRegistration, ...body } = current.body.policy;
  await client.request("PUT", "/v1/policy", { token, body, expect: 200, label: "saveDefault" });
  tick();
  return { ...owner, userId: boot.body.userId };
}

export async function mintAgentTokens(world: MockWorld, owner: SeededOwner): Promise<SeededAgent[]> {
  const agents: SeededAgent[] = [];
  for (const [label, body] of [
    ["claudeCode", { name: "Claude Code" }],
    ["hermes", { name: "Hermes", expiresInDays: 30 }],
  ] as const) {
    const created = await world.client.request<CreatedAgentToken>("POST", "/v1/agent-tokens", { token: owner.identityToken, body, expect: 201, label });
    agents.push({ id: created.body.id, name: created.body.name, token: created.body.token });
    world.tc.clock.advance(SEED_STEP_MS);
  }
  return agents;
}

/** The owner registers an EVM address: pera issues the pera: message, the owner signs it with SEP-53. */
export async function registerBridgeDestination(world: MockWorld, owner: SeededOwner, address: string = SEED_BRIDGE_DESTINATION): Promise<string> {
  const token = owner.identityToken;
  const challenge = await world.client.request<BridgeDestinationChallenge>("POST", "/v1/bridge-destination", { token, body: { address }, expect: 200, label: "register" });
  await world.client.request("POST", "/v1/bridge-destination/confirm", {
    token,
    body: { address, signature: owner.sign(challenge.body.hashHex) },
    expect: 200,
    label: "confirm",
  });
  world.tc.clock.advance(SEED_STEP_MS);
  return address;
}

/** History: a write the owner approved (succeeded), a write and a pay the policy denied (never reached the owner). */
export async function seedHistory(world: MockWorld, owner: SeededOwner, agent: SeededAgent): Promise<Seeded["history"]> {
  const { client, tc } = world;
  const ping = toolStatus(
    await client.callTool(
      agent.token,
      "write",
      { contract_id: TEST_DEMO_CONTRACT_ID, function: "ping", args: { note: "hello from pera" }, reason: "Check that pera's demo contract answers" },
      { label: "writeAsk" },
    ),
    "write ping",
    "pending_approval",
  );
  tc.clock.advance(SEED_STEP_MS);
  const done = await approveCard(client, owner, ping.approval_id!, { label: "write", between: () => tc.clock.advance(SEED_STEP_MS) });
  if (done.status !== "succeeded") throw new Error(`seed: the approved write ended ${done.status}`);
  tc.clock.advance(SEED_STEP_MS);

  const deniedWrite = toolStatus(
    await client.callTool(agent.token, "write", { contract_id: STRANGER_CONTRACT_ID, function: "drain", args: {}, reason: "Call a contract the user mentioned" }, { label: "writeDenied" }),
    "write to an unlisted contract",
    "denied",
  );
  tc.clock.advance(SEED_STEP_MS);
  const deniedPay = toolStatus(
    await client.callTool(agent.token, "pay", { url: SEED_DENIED_PAY_URL, reason: "Fetch the latest prices" }, { label: "payDenied" }),
    "pay to an unlisted host",
    "denied",
  );
  tc.clock.advance(SEED_STEP_MS);
  return { succeeded: ping.operation_id!, deniedWrite: deniedWrite.operation_id!, deniedPay: deniedPay.operation_id! };
}

/** Two cards left for the owner: pay 0.01 USDC to pera's demo resource, and bridge 1 USDC (approve, then burn). */
export async function seedPendingCards(world: MockWorld, agent: SeededAgent): Promise<Seeded["cards"]> {
  const { client, tc } = world;
  world.syncLedgers();
  const pay = toolStatus(
    await client.callTool(agent.token, "pay", { url: SEED_PAY_URL, reason: "Weather in Ankara for the user's trip" }, { label: "payAsk" }),
    "pay the demo resource",
    "pending_approval",
  );
  tc.clock.advance(SEED_STEP_MS);
  const bridge = toolStatus(
    await client.callTool(agent.token, "bridge", { amount: "1", reason: "Move 1 USDC to the user's Base Sepolia address" }, { label: "bridgeAsk" }),
    "bridge 1 USDC",
    "pending_approval",
  );
  tc.clock.advance(SEED_STEP_MS);
  return { pay: pay.approval_id!, bridge: bridge.approval_id! };
}

/** The whole scenario on a fresh world. */
export async function seedWorld(world: MockWorld): Promise<Seeded> {
  const owner = await onboardOwner(world, newPrivyOwner(world.tc));
  const agents = await mintAgentTokens(world, owner);
  const bridgeDestination = await registerBridgeDestination(world, owner);
  const history = await seedHistory(world, owner, agents[0]!);
  const cards = await seedPendingCards(world, agents[0]!);
  return { owner, agents, bridgeDestination, cards, history };
}
