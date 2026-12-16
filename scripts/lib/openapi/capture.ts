/**
 * The examples in docs/openapi.json, captured by running the offline API through every route: the dev
 * mock's seed, then the owner approves and rejects cards, runs two auto grants to their end, revokes a
 * token and reads the history, the events and the stream; an assistant talks MCP and opens a sign and
 * a swap card; and the common errors are provoked once. The clock starts at the kit's TEST_NOW and
 * moves only between steps.
 */
import { NETWORK_PASSPHRASE } from "@pera/core";
import { sacTransferEvent, sep41TransferEvent, TEST_DEMO_CONTRACT_ID, TEST_NOW, TEST_SOROSWAP_ROUTER, type TestContext } from "@pera/api/testing";
import { PAIR, quoteRouterBody, swapTx } from "@pera/swap/testing";
import { Account, Asset, Operation, scValToNative, StrKey, TransactionBuilder } from "@stellar/stellar-sdk";
import { approveCard, seedWorld, SEED_STEP_MS, type SeededOwner } from "../dev-mock/seed";
import { MCP_PROTOCOL_VERSION, rpcMessages, type MockClient, type RecordedExchange, type ToolCallAnswer } from "../dev-mock/client";
import type { GrantView, PolicyView } from "../dev-mock/internals";
import { notifyBridgeTransfers } from "../dev-mock/internals";
import { createFakeRelayer } from "../dev-mock/relayer";
import { createMockWorld, type MockWorld } from "../dev-mock/world";

/** One frame of GET /v1/events/stream. */
export interface StreamFrame {
  id: string;
  event: string;
  data: unknown;
}

export interface Capture {
  exchanges: RecordedExchange[];
  /** Frames the stream replayed after a cursor (rendered as text once normalised). */
  stream: StreamFrame[];
  /** The SSE framing of one /mcp response, with its JSON-RPC message replaced by "{…}". */
  mcpFraming: string;
}

/** An id nobody owns: well-formed, so the answer is 404. */
const UNKNOWN_ID = "00000000-0000-4000-8000-000000000000";

/** The MCP revision the SDK serves on its modern path: the revision in a header, the method in Mcp-Method, an _meta envelope. */
const MODERN_MCP_REVISION = "2026-07-28";
const MODERN_MCP_META = {
  "io.modelcontextprotocol/protocolVersion": MODERN_MCP_REVISION,
  "io.modelcontextprotocol/clientInfo": { name: "example-assistant", version: "1.0.0" },
  "io.modelcontextprotocol/clientCapabilities": {},
};

/** The payee of the sign card's payment: fixed bytes, so it is the same in both runs. Nobody holds its key. */
const SIGN_PAYEE = StrKey.encodeEd25519PublicKey(Buffer.alloc(32, 0x5e));

/** Soroswap's test USDC: what the kit's recorded router quote buys for 1 XLM. */
const SOROSWAP_TEST_USDC = quoteRouterBody()["assetOut"] as string;

/** The owner's unsigned payment of 1 XLM, valid for 5 minutes, as an assistant brings it to sign. */
function paymentXdr(tc: TestContext, owner: string): string {
  const sequence = (tc.chain.sequenceOf(owner) ?? 0n).toString();
  const maxTime = Math.floor(tc.clock.now() / 1000) + 300;
  return new TransactionBuilder(new Account(owner, sequence), { fee: "100", networkPassphrase: NETWORK_PASSPHRASE, timebounds: { minTime: 0, maxTime } })
    .addOperation(Operation.payment({ destination: SIGN_PAYEE, asset: Asset.native(), amount: "1" }))
    .build()
    .toXDR();
}

/**
 * The kit's fake Soroswap with a usable route, so a swap opens a card: its recorded router quote (1 XLM
 * for the test USDC), /quote/build answering the router swap of that quote as the owner's next
 * transaction, and the router's simulation moving the XLM in and the test USDC out. Returns the undo.
 */
function soroswapMarket(tc: TestContext): () => void {
  const { amountOut } = quoteRouterBody() as { amountOut: string };
  tc.useSoroswap({
    build: (body) => {
      const b = body as { quote: { assetIn: string; assetOut: string; amountIn: string; otherAmountThreshold: string }; from: string };
      const xdr = swapTx({
        kind: "router",
        owner: b.from,
        contract: TEST_SOROSWAP_ROUTER,
        tokenIn: b.quote.assetIn,
        tokenOut: b.quote.assetOut,
        amountIn: BigInt(b.quote.amountIn),
        minOut: BigInt(b.quote.otherAmountThreshold),
        sequence: (tc.chain.sequenceOf(b.from) ?? 0n).toString(),
      });
      return { status: 201, body: { xdr } };
    },
  });
  // Router arguments: (amount_in, amount_out_min, path, to, deadline).
  const unregister = tc.chain.simulateCall(TEST_SOROSWAP_ROUTER, "swap_exact_tokens_for_tokens", (args, tx) => ({
    events: [sacTransferEvent("XLM", tx.source, PAIR, BigInt(scValToNative(args[0]!) as bigint)), sep41TransferEvent(SOROSWAP_TEST_USDC, PAIR, scValToNative(args[3]!) as string, amountOut)],
  }));
  return () => {
    unregister();
    tc.useSoroswap({});
  };
}

/** The approval a tool call opened; any other answer breaks the capture loudly. */
function cardOf(answer: ToolCallAnswer, what: string): string {
  const r = answer.result as { status?: string; approval_id?: string } | null;
  if (r?.status !== "pending_approval" || !r.approval_id) throw new Error(`capture: ${what} answered ${JSON.stringify(answer.result ?? answer.rpcError)}, expected pending_approval`);
  return r.approval_id;
}

/**
 * POST /mcp as no MCP client sends it on purpose (a notification, a bad body, wrong headers), recorded
 * with the refusal the API or the MCP SDK answers. The status is checked, so the document's claims about
 * these answers fail the generation when they stop holding.
 */
async function rawMcp(
  world: MockWorld,
  exchanges: RecordedExchange[],
  token: string,
  label: string,
  expect: number,
  req: { message?: unknown; payload?: string; contentType?: string; accept?: string | null; headers?: Record<string, string> },
): Promise<void> {
  const headers: Record<string, string> = { authorization: `Bearer ${token}`, "content-type": req.contentType ?? "application/json", "mcp-protocol-version": MCP_PROTOCOL_VERSION };
  if (req.accept !== null) headers.accept = req.accept ?? "application/json, text/event-stream";
  Object.assign(headers, req.headers);
  const res = await world.app.inject({ method: "POST", url: "/mcp", headers, payload: req.payload ?? JSON.stringify(req.message) });
  if (res.statusCode !== expect) throw new Error(`capture: ${label}: POST /mcp answered ${res.statusCode}, expected ${expect}: ${res.body.slice(0, 500)}`);
  exchanges.push({
    label,
    method: "POST",
    route: "/mcp",
    auth: "agent",
    // Only a message is an example of a request; the bad bodies are not.
    ...(req.message === undefined ? {} : { requestBody: req.message }),
    status: res.statusCode,
    contentType: res.headers["content-type"] === undefined ? null : String(res.headers["content-type"]),
    body: res.body === "" ? null : (JSON.parse(res.body) as unknown),
  });
}

interface GrantDraft {
  grant: GrantView;
  tx: { xdr: string; hashHex: string };
}

/** Draft → recorded → (pera's signer added, as the owner's addSigners does) → active. */
async function activeGrant(world: MockWorld, owner: SeededOwner, agentTokenIds: string[], labels: { draft?: string; recorded?: string; activate?: string } = {}) {
  const { client, tc } = world;
  const token = owner.identityToken;
  const draft = await client.request<GrantDraft>("POST", "/v1/grants", { token, body: { days: 7, agentTokenIds }, expect: 201, ...(labels.draft ? { label: labels.draft } : {}) });
  tc.clock.advance(SEED_STEP_MS);
  const params = { id: draft.body.grant.id };
  await client.request("POST", "/v1/grants/:id/record", {
    token,
    params,
    body: { xdr: draft.body.tx.xdr, signature: owner.sign(draft.body.tx.hashHex) },
    expect: 200,
    ...(labels.recorded ? { label: labels.recorded } : {}),
  });
  tc.clock.advance(SEED_STEP_MS);
  if (labels.activate) await client.request("POST", "/v1/grants/:id/activate", { token, params, expect: 409, label: "signerNotAddedYet" });
  tc.privy.addSigner(owner.privyWalletId);
  await client.request("POST", "/v1/grants/:id/activate", { token, params, expect: 200, ...(labels.activate ? { label: labels.activate } : {}) });
  tc.clock.advance(SEED_STEP_MS);
  return draft.body.grant;
}

/** GET /v1/events/stream over a real socket: the frames replayed after `cursor`, up to `count`. */
async function captureStream(world: MockWorld, client: MockClient, token: string, cursor: string, count: number): Promise<StreamFrame[]> {
  await world.app.listen({ host: "127.0.0.1", port: 0 });
  const address = world.app.server.address();
  if (typeof address !== "object" || address === null) throw new Error("capture: the stream server has no port");
  const ticket = await client.request<{ ticket: string }>("POST", "/v1/events/ticket", { token, expect: 200 });
  const abort = new AbortController();
  // A stream that never sends would otherwise hold the generation until the test times out.
  const timer = setTimeout(() => abort.abort(new Error("capture: the stream sent too little within 10 s")), 10_000);
  const url = `http://127.0.0.1:${address.port}/v1/events/stream?ticket=${encodeURIComponent(ticket.body.ticket)}&cursor=${encodeURIComponent(cursor)}`;
  const frames: StreamFrame[] = [];
  try {
    const res = await fetch(url, { signal: abort.signal });
    if (res.status !== 200 || !res.body) throw new Error(`capture: the stream answered ${res.status}`);
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    while (frames.length < count) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let cut: number;
      while (frames.length < count && (cut = buffer.indexOf("\n\n")) >= 0) {
        const raw = buffer.slice(0, cut);
        buffer = buffer.slice(cut + 2);
        const id = /^id: (.+)$/m.exec(raw)?.[1];
        const event = /^event: (.+)$/m.exec(raw)?.[1];
        const data = /^data: (.+)$/m.exec(raw)?.[1];
        if (id && event && data) frames.push({ id, event, data: JSON.parse(data) as unknown });
      }
    }
  } finally {
    clearTimeout(timer);
    abort.abort();
  }
  if (frames.length < count) throw new Error(`capture: the stream replayed ${frames.length} of ${count} frames`);
  return frames;
}

export async function captureExamples(): Promise<Capture> {
  const exchanges: RecordedExchange[] = [];
  const world = await createMockWorld({ now: TEST_NOW, recorder: (e) => exchanges.push(e) });
  try {
    const { client, tc } = world;
    const tick = () => tc.clock.advance(SEED_STEP_MS);
    const seeded = await seedWorld(world);
    const { owner } = seeded;
    const token = owner.identityToken;
    const [claude, hermes] = seeded.agents as [(typeof seeded.agents)[0], (typeof seeded.agents)[0]];

    // ── The dashboard's reads after the seed ──────────────────────────────
    await client.request("GET", "/v1/me", { token, expect: 200, label: "seededOwner" });
    await client.request("POST", "/v1/me/bootstrap", { token, expect: 200, label: "returningLogin" });
    await client.request("POST", "/v1/wallet/fund", { token, expect: 200, label: "alreadyFunded" });
    await client.request("GET", "/v1/approvals", { token, query: { status: "pending,awaiting_signature" }, expect: 200, label: "waitingForTheOwner" });
    await client.request("GET", "/v1/approvals/:id", { token, params: { id: seeded.cards.bridge }, expect: 200, label: "twoStepBridgeCard" });
    await client.request("GET", "/v1/policy", { token, expect: 200, label: "savedPolicy" });

    // ── The owner approves both cards; the relayer mints the bridge ───────
    await approveCard(client, owner, seeded.cards.pay, { label: "pay", between: tick });
    tick();
    await approveCard(client, owner, seeded.cards.bridge, { label: "bridge", between: tick });
    tick();
    tc.clock.advance(30_000);
    await createFakeRelayer(world, 30_000).tick();
    await notifyBridgeTransfers(tc.ctx, world.services);
    tick();
    const beforeReject = await client.request<{ nextCursor: string }>("GET", "/v1/events", { token, query: { limit: "500" }, expect: 200 });

    // ── A card the owner rejects, and a second reject ─────────────────────
    const tip = await client.callTool(claude.token, "write", {
      contract_id: TEST_DEMO_CONTRACT_ID,
      function: "tip",
      args: { from: owner.address, amount: "5000000" },
      reason: "Tip the demo contract 0.5 USDC",
    });
    const tipCard = (tip.result as { approval_id: string }).approval_id;
    tick();
    await client.request("POST", "/v1/approvals/:id/reject", { token, params: { id: tipCard }, expect: 200, label: "rejected" });
    tick();
    await client.request("POST", "/v1/approvals/:id/reject", { token, params: { id: tipCard }, expect: 409, label: "alreadyDecided" });
    await client.request("GET", "/v1/approvals/:id", { token, params: { id: UNKNOWN_ID }, expect: 404, label: "unknownApproval" });

    // ── Auto mode: autoTools, a grant for one assistant, a call without asking ──
    const policy = (await client.request<PolicyView>("GET", "/v1/policy", { token, expect: 200 })).body.policy;
    const { bridgeDestination, ...policyBody } = policy;
    await client.request("PUT", "/v1/policy", { token, body: { ...policyBody, bridgeDestination }, expect: 400, label: "bridgeDestinationInBody" });
    await client.request("PUT", "/v1/policy", { token, body: { ...policyBody, autoTools: ["pay", "write"] }, expect: 200, label: "autoToolsForAGrant" });
    tick();
    const grant = await activeGrant(world, owner, [claude.id], { draft: "sevenDaysForClaudeCode", recorded: "recorded", activate: "active" });
    await client.request("GET", "/v1/grants/current", { token, expect: 200, label: "activeGrant" });
    await client.request("GET", "/v1/public/grants/:hash", { token: null, params: { hash: grant.rulesHash }, expect: 200, label: "recordedRules" });
    await client.request("GET", "/v1/public/grants/:hash", { token: null, params: { hash: "0".repeat(64) }, expect: 404, label: "unknownHash" });
    await client.callTool(
      claude.token,
      "write",
      { contract_id: TEST_DEMO_CONTRACT_ID, function: "ping", args: { note: "inside the grant" }, reason: "Check the demo contract" },
      { label: "writeAuto" },
    );
    tick();
    // The owner removes pera's signer in the browser, then tells pera.
    tc.privy.removeSigners(owner.privyWalletId);
    await client.request("POST", "/v1/grants/:id/signer-removed", { token, params: { id: grant.id }, expect: 200, label: "removedByOwner" });
    tick();

    // ── A second grant ended with the kill switch ─────────────────────────
    // One assistant per grant: the rules list token hashes sorted, and random hashes sort differently per run.
    const second = await activeGrant(world, owner, [hermes.id]);
    const killed = await client.request<{ tx: { xdr: string; hashHex: string } }>("POST", "/v1/grants/:id/kill", { token, params: { id: second.id }, expect: 200, label: "killSwitch" });
    tick();
    await client.request("POST", "/v1/grants/:id/signer-cleared", { token, params: { id: second.id }, expect: 200, label: "recordStillOnChain" });
    await client.request("POST", "/v1/owner-tx/submit", {
      token,
      body: { xdr: killed.body.tx.xdr, signature: owner.sign(killed.body.tx.hashHex) },
      expect: 200,
      label: "killTransaction",
    });
    tick();
    await client.request("POST", "/v1/owner-tx/submit", { token, body: { xdr: killed.body.tx.xdr, signature: `0x${"00".repeat(64)}` }, expect: 400, label: "badSignature" });

    // ── Agent tokens ──────────────────────────────────────────────────────
    await client.request("DELETE", "/v1/agent-tokens/:id", { token, params: { id: hermes.id }, expect: 200, label: "revoked" });
    tick();
    await client.request("GET", "/v1/agent-tokens", { token, expect: 200, label: "activeAndRevoked" });

    // ── History, events, the stream ───────────────────────────────────────
    await client.request("GET", "/v1/operations", { token, expect: 200, label: "history" });
    await client.request("GET", "/v1/operations", { token, query: { verdict: "deny" }, expect: 200, label: "deniedOnly" });
    const firstPage = await client.request<{ nextCursor: string }>("GET", "/v1/operations", { token, query: { limit: "2" }, expect: 200, label: "firstPage" });
    await client.request("GET", "/v1/operations", { token, query: { limit: "2", cursor: firstPage.body.nextCursor }, expect: 200, label: "nextPage" });
    await client.request("GET", "/v1/events", { token, query: { limit: "5" }, expect: 200, label: "latest" });
    await client.request("GET", "/v1/events", { token, query: { cursor: beforeReject.body.nextCursor, limit: "3" }, expect: 200, label: "afterCursor" });
    await client.request("GET", "/v1/events", { token, query: { cursor: "not-a-cursor" }, expect: 400, label: "invalidCursor" });
    await client.request("POST", "/v1/events/ticket", { token, expect: 200, label: "ticket" });
    await client.request("GET", "/v1/events/stream", { token: null, query: { ticket: "used-or-expired" }, expect: 401, label: "ticketInvalid" });
    const stream = await captureStream(world, client, token, beforeReject.body.nextCursor, 3);

    // ── An assistant over MCP ─────────────────────────────────────────────
    await client.rpc(claude.token, "initialize", { protocolVersion: MCP_PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: "example-assistant", version: "1.0.0" } }, { label: "initialize" });
    await client.rpc(claude.token, "tools/list", {}, { label: "toolsList" });
    await client.callTool(claude.token, "wallet", {}, { label: "wallet" });
    await client.callTool(claude.token, "approval_status", { approval_id: seeded.cards.pay, wait_seconds: 0 }, { label: "approvalStatus" });
    await client.rpc(null, "tools/list", {}, { label: "missingToken" });
    await client.rpc(owner.identityToken, "tools/list", {}, { label: "identityTokenOnMcp" });
    await client.rpc(claude.token, "tools/list", {}, { label: "foreignOrigin", headers: { origin: "https://elsewhere.example" } });
    await client.request("GET", "/mcp", { token: claude.token, auth: "agent", expect: 405, label: "getNotAllowed" });
    const listTools = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
    const raw = (label: string, expect: number, req: Parameters<typeof rawMcp>[5]) => rawMcp(world, exchanges, claude.token, label, expect, req);
    await raw("notification", 202, { message: { jsonrpc: "2.0", method: "notifications/initialized" } });
    await raw("malformedJson", 400, { payload: '{"jsonrpc":"2.0","id":1,' });
    await raw("notJsonRpc", 400, { payload: JSON.stringify({ jsonrpc: "2.0", id: 1 }) });
    await raw("missingAccept", 406, { payload: listTools, accept: null });
    // Over the API's body limit (256 KiB today); a larger limit makes this step fail, not pass quietly.
    await raw("tooLarge", 413, { payload: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: { pad: "x".repeat(512 * 1024) } }) });
    await raw("plainText", 415, { payload: listTools, contentType: "text/plain" });
    await raw("formBody", 415, { payload: "method=tools%2Flist", contentType: "application/x-www-form-urlencoded" });
    // The 2026-07-28 path answers its own way: a request that breaks the revision's rules gets the SDK's
    // details in data, and an unknown method is a 404 instead of an error in the stream.
    const modern = (method: string) => ({ "mcp-protocol-version": MODERN_MCP_REVISION, "mcp-method": method });
    await raw("modernEnvelopeMissing", 400, { payload: listTools, headers: modern("tools/list") });
    await raw("modernUnknownMethod", 404, { payload: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "no/such", params: { _meta: MODERN_MCP_META } }), headers: modern("no/such") });
    const framing = await world.app.inject({
      method: "POST",
      url: "/mcp",
      headers: { authorization: `Bearer ${claude.token}`, "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": MCP_PROTOCOL_VERSION },
      payload: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    if (rpcMessages(framing).length !== 1) throw new Error("capture: /mcp did not answer with one JSON-RPC message");
    const mcpFraming = framing.body.replace(/^data: .*$/m, "data: {…}");

    // ── A sign card and a swap card, as the dashboard reads them ──────────
    // After the owner's own steps, so their examples keep their timestamps. No grant is active any
    // more, so both calls wait for the owner.
    const signAsk = await client.callTool(
      claude.token,
      "sign",
      { kind: "transaction", xdr: paymentXdr(tc, owner.address), reason: "Pay the 1 XLM the user owes a friend" },
      { label: "signAsk" },
    );
    tick();
    await client.request("GET", "/v1/approvals/:id", { token, params: { id: cardOf(signAsk, "sign") }, expect: 200, label: "signCard" });
    const closeMarket = soroswapMarket(tc);
    const swapAsk = await client.callTool(
      claude.token,
      "swap",
      { asset_in: "XLM", asset_out: SOROSWAP_TEST_USDC, amount: "1", reason: "Swap 1 XLM for Soroswap's test USDC" },
      { label: "swapAsk" },
    );
    closeMarket();
    tick();
    await client.request("GET", "/v1/approvals/:id", { token, params: { id: cardOf(swapAsk, "swap") }, expect: 200, label: "swapCard" });

    // Every event so far: one example frame per event type for the stream.
    await client.request("GET", "/v1/events", { token, query: { limit: "500" }, expect: 200, label: "_allEvents" });

    // ── The dashboard API's own refusals ──────────────────────────────────
    await client.request("GET", "/v1/me", { token: null, expect: 401, label: "missingToken" });
    await client.request("GET", "/v1/me", { token: "not-a-privy-identity-token", auth: "other", expect: 401, label: "invalidIdentityToken" });
    await client.request("GET", "/v1/me", { token: claude.token, auth: "agent", expect: 403, label: "agentTokenOnDashboard" });

    return { exchanges, stream, mcpFraming };
  } finally {
    await world.close();
  }
}
