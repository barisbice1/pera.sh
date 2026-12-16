/**
 * /__dev: the dev mock's own routes, registered on the mock's Fastify instance and never part of
 * apps/api. They stand in for what happens outside pera in the real product: the owner's Privy
 * signature in the browser (signRawHash) and signer changes (addSigners / removeSigners), time
 * passing, and an assistant calling a tool over MCP. CORS is the API's (DASHBOARD_ORIGINS).
 */
import { z } from "zod";
import type { ApiApp, ToolCallAnswer } from "./client";
import { MAX_ADVANCE_MS, type ClockControl, type ClockMode } from "./clock";
import { errorBody } from "./internals";
import type { Seeded, SeededAgent } from "./seed";
import type { MockWorld } from "./world";

/** What the background work did in one pass (POST /__dev/clock runs one right after the move). */
export interface JobsPass {
  grantsEnded: number;
  approvalsChanged: number;
  unknownResolved: number;
  minted: number;
  notified: number;
}

/** The running mock, once seeded; the routes answer 503 before that. */
export interface DevRuntime {
  world: MockWorld;
  seeded: Seeded;
  clock: ClockControl;
  mode: ClockMode;
  url: string;
  /** The API's jobs once, then the fake relayer and the bridge announcement, as after time has passed. */
  runJobs(): Promise<JobsPass>;
}

const HASH_HEX = /^(0x)?[0-9a-fA-F]{64}$/;

export const DevSignBody = z.strictObject({
  hashHex: z.string().regex(HASH_HEX, { error: "hashHex: a 32-byte hash as 64 hex characters, 0x optional" }),
});

export const DevClockBody = z.strictObject({ advanceMs: z.number().int().min(0).max(MAX_ADVANCE_MS) });

export const DevAgentCallBody = z.strictObject({
  tool: z.string().min(1).max(64),
  arguments: z.record(z.string(), z.unknown()).default({}),
  /** An agent token's name or id; default the first seeded one ("Claude Code"). */
  agent: z.string().min(1).max(100).optional(),
});

export const DevSignersBody = z.strictObject({ action: z.enum(["add", "remove"]) });

function pickAgent(agents: readonly SeededAgent[], wanted: string | undefined): SeededAgent | null {
  if (wanted === undefined) return agents[0] ?? null;
  const lower = wanted.toLowerCase();
  return agents.find((a) => a.id === wanted || a.name.toLowerCase() === lower) ?? null;
}

/** The Host values of a request sent to the mock's own address: 127.0.0.1:<port> or localhost:<port>. */
function loopbackHosts(url: string): Set<string> {
  const { port } = new URL(url);
  const names = ["127.0.0.1", "localhost"];
  // An empty port is the URL's default (80), which browsers leave out of Host.
  return new Set(port === "" ? names.flatMap((n) => [n, `${n}:80`]) : names.map((n) => `${n}:${port}`));
}

async function signerList(world: MockWorld, walletId: string) {
  const wallet = await world.tc.privy.getWallet(walletId);
  return wallet.additionalSigners.map((s) => ({ signerId: s.signerId, policyIds: [...s.overridePolicyIds], isPera: s.signerId === world.tc.privy.signerId }));
}

export function registerDevRoutes(app: ApiApp, runtime: () => DevRuntime | null): void {
  // The routes exist before seeding starts (inject readies the app); they answer once it is done.
  app.addHook("onRequest", async (req, reply) => {
    // The matched route, not the raw URL: /%5F%5Fdev/state reaches the /__dev/state handler too.
    if (!(req.routeOptions.url ?? req.url).startsWith("/__dev/")) return;
    const running = runtime();
    if (running === null) {
      return reply.code(503).send(errorBody("mock_starting", "The dev mock is still seeding; try again in a moment."));
    }
    // Loopback binding keeps other machines out. A web page that rebinds its own name to 127.0.0.1 is
    // same-origin to the browser, so CORS does not stop it: its requests still carry its name as Host.
    if (!loopbackHosts(running.url).has((req.headers.host ?? "").toLowerCase())) {
      return reply.code(403).send(errorBody("host_not_allowed", "The dev routes answer only requests to Host 127.0.0.1:<port> or localhost:<port>."));
    }
  });
  const rt = (): DevRuntime => runtime()!;

  /** Privy's signRawHash in the browser: the seeded owner's ed25519 signature over a 32-byte hash. */
  app.post("/__dev/sign", async (req) => {
    const { seeded } = rt();
    const { hashHex } = DevSignBody.parse(req.body ?? {});
    return { signature: seeded.owner.sign(hashHex), address: seeded.owner.address, fake: true };
  });

  /** Time passes: the kit clock moves forward, then the jobs and the fake relayer run once. */
  app.post("/__dev/clock", async (req) => {
    const { world, clock, mode, runJobs } = rt();
    const { advanceMs } = DevClockBody.parse(req.body ?? {});
    clock.advance(advanceMs);
    const jobs = await runJobs();
    return { mode, now: new Date(world.tc.clock.now()).toISOString(), ledger: world.tc.chain.currentLedger().sequence, offsetMs: clock.offsetMs, jobs };
  });

  /** An assistant's tools/call over /mcp with a seeded agent token; a new card reaches the dashboard over SSE. */
  app.post("/__dev/agent-call", async (req, reply) => {
    const { world, seeded } = rt();
    const body = DevAgentCallBody.parse(req.body ?? {});
    const agent = pickAgent(seeded.agents, body.agent);
    if (!agent) {
      return reply.code(404).send(errorBody("agent_not_found", `No seeded agent token named or with id "${body.agent}".`, { agents: seeded.agents.map((a) => a.name) }));
    }
    const answer: ToolCallAnswer = await world.client.callTool(agent.token, body.tool, body.arguments);
    return { agent: { id: agent.id, name: agent.name }, ...answer };
  });

  /** The owner's addSigners / removeSigners on the Privy wallet (pera's key quorum), for grant activation and its end. */
  app.post("/__dev/signers", async (req) => {
    const { world, seeded } = rt();
    const { action } = DevSignersBody.parse(req.body ?? {});
    if (action === "add") {
      const present = (await signerList(world, seeded.owner.privyWalletId)).some((s) => s.isPera);
      if (!present) world.tc.privy.addSigner(seeded.owner.privyWalletId);
    } else {
      world.tc.privy.removeSigners(seeded.owner.privyWalletId);
    }
    return { signers: await signerList(world, seeded.owner.privyWalletId) };
  });

  /** What was seeded, the fake tokens, the clock and the cards as they stand. */
  app.get("/__dev/state", async () => {
    const { world, seeded, clock, mode, url } = rt();
    const approvals = await world.services.approvals.list(seeded.owner.userId);
    return {
      fake: true,
      note: "Everything here is fake and offline: Privy, the Stellar chain, x402, Circle. The tokens work only against this mock.",
      api: url,
      dashboardOrigins: world.tc.ctx.env.DASHBOARD_ORIGINS,
      clock: { mode, now: new Date(world.tc.clock.now()).toISOString(), offsetMs: clock.offsetMs, ledger: world.tc.chain.currentLedger().sequence },
      owner: {
        userId: seeded.owner.userId,
        privyUserId: seeded.owner.privyUserId,
        privyWalletId: seeded.owner.privyWalletId,
        address: seeded.owner.address,
        identityToken: seeded.owner.identityToken,
        signers: await signerList(world, seeded.owner.privyWalletId),
      },
      agents: seeded.agents.map((a) => ({ id: a.id, name: a.name, token: a.token })),
      bridgeDestination: seeded.bridgeDestination,
      seeded: { cards: seeded.cards, history: seeded.history },
      approvals: approvals.map((a) => ({ id: a.id, tool: a.tool, status: a.status, step: a.step, title: a.card.title })),
    };
  });
}
