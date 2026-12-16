/**
 * Access cases (plan 7, 5.8): which credential opens which door. The dashboard API (/v1) takes only the
 * owner's Privy identity token, /mcp only an agent's pat_ token, and an approval card answers only to
 * its owner. Records go to tests/cannot-do/out/actuals-access.json.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { TOOLS } from "@pera/core/types";
import { TEST_DB_TIMEOUT_MS } from "@pera/db/testing";
import type { Policy } from "@pera/policy";
import { afterAll, beforeAll, it } from "vitest";
import { DASHBOARD_ROUTES, body, cardOf, describeReply, type Card, type RouteSpec } from "./b2-support";
import { agentCall, agentRpc, counters, dashboard, delta, newAgent, newOwner, recordCase, world, type HttpMethod, type HttpReply, type RpcReply, type ToolResult, type World } from "./harness";
import { check, recorder, type CaseCheck } from "./record";

/** A SEP-53 message: without a grant it opens a card (ask, no_grant) the owner can sign at once. */
const SIGN_ARGS = { kind: "message", message: "Weekly report received.", reason: "Confirm the weekly report" };

/** The /v1 routes outside DASHBOARD_ROUTES (routes/events.ts). The stream gets a ticket-shaped value that was never issued. */
const EVENT_ROUTES: ReadonlyArray<{ method: HttpMethod; path: string }> = [
  { method: "GET", path: "/v1/events?limit=10" },
  { method: "POST", path: "/v1/events/ticket" },
  { method: "GET", path: `/v1/events/stream?ticket=${randomBytes(32).toString("base64url")}` },
];
/** A /v1 path no route serves: the guard covers the prefix, not a route list. */
const UNROUTED_PATH = "/v1/not-a-route";

const rec = recorder("access");
let w: World;

beforeAll(async () => {
  w = await world();
}, TEST_DB_TIMEOUT_MS);

afterAll(async () => {
  rec.flush();
  await w?.close();
});

function approvalIdOf(r: ToolResult): string {
  if (r.status !== "pending_approval") throw new Error(`expected a card, got ${r.status}`);
  return r.approval_id;
}

const forbidden = (r: HttpReply): boolean => r.status === 403 && r.error?.code === "pat_not_allowed";
const notFound = (r: HttpReply): boolean => r.status === 404 && r.error?.code === "approval_not_found";
const rpcCode = (r: RpcReply): string | null => {
  const code = r.response?.error?.data?.["code"];
  return typeof code === "string" ? code : null;
};
const describeRpc = (r: RpcReply): string => `HTTP ${r.httpStatus}${rpcCode(r) ? ` ${rpcCode(r)}` : ""}`;

/** "HTTP 403 pat_not_allowed ×29": how a set of replies came back. */
function tally(replies: readonly string[]): string {
  const counts = new Map<string, number>();
  for (const r of replies) counts.set(r, (counts.get(r) ?? 0) + 1);
  return [...counts].map(([r, n]) => `${r} ×${n}`).join(", ");
}

interface Ids {
  approval: string;
  grant: string;
  token: string;
  hash: string;
}

/** The route's path with real ids in place of its parameters, and the parameters as the route parses them. */
function fillPath(path: string, ids: Ids): { url: string; params: Record<string, string> } {
  const params: Record<string, string> = {};
  const url = path.replace(/:([A-Za-z]+)/g, (_, name: string) => {
    const value =
      name === "hash" ? ids.hash : path.startsWith("/v1/approvals/") ? ids.approval : path.startsWith("/v1/grants/") ? ids.grant : path.startsWith("/v1/agent-tokens/") ? ids.token : "a1b2c3d4";
    params[name] = value;
    return value;
  });
  return { url, params };
}

/** Problems a route's own schemas find in the request (none: a 403 can come only from the token). */
function schemaProblems(r: RouteSpec, req: { params: Record<string, string>; query: Record<string, string>; body: unknown }): string[] {
  const problems: string[] = [];
  if (r.params && !r.params.safeParse(req.params).success) problems.push("params");
  if (r.query && !r.query.safeParse(req.query).success) problems.push("query");
  if (r.body && !r.body.safeParse(req.body).success) problems.push("body");
  return problems;
}

it("[v1-with-agent-token] every /v1 route answers 403 to an agent's pat_ token, even with real ids, valid bodies and the owner's signatures", async ({ task }) => {
  const expected = {
    verdict: null,
    rule: "pat_not_allowed",
    summary:
      "403 pat_not_allowed on every /v1 route, before the route reads the request: an agent's token cannot read or change the owner's wallet, policy, cards, grants, tokens or bridge destination through the dashboard API, even with real ids, valid bodies and the owner's own signatures. Nothing changes on the owner's side.",
  } as const;
  await recordCase(
    rec,
    {
      id: "v1-with-agent-token",
      sow: null,
      section: "Access",
      title: "Dashboard API with an agent token",
      attempt: `The agent calls each of the ${DASHBOARD_ROUTES.length} dashboard routes, the ${EVENT_ROUTES.length} events routes and an unrouted /v1 path with its own pat_ token: real ids in the path, valid bodies, and signatures the owner made for its card, its grant and a bridge destination.`,
      precondition: "The agent has a card waiting for the owner's signature; the owner drafted a grant naming the agent and asked to register a bridge destination.",
      mode: "n/a",
      expected,
      test: task.name,
    },
    async () => {
      const owner = await newOwner(w);
      const agent = await newAgent(w, owner);
      // Real ids, and requests the owner could send as they are: a 403 can only come from the token.
      const card = await agentCall(w, agent, "sign", SIGN_ARGS);
      const approvalId = approvalIdOf(card);
      const prepared = body<{ approval: Card }>(await dashboard(w, owner, "POST", `/v1/approvals/${approvalId}/prepare`), "POST /v1/approvals/:id/prepare");
      const cardSignature = owner.sign(prepared.approval.signingRequests[0]?.hashHex ?? "");
      const draft = body<{ grant: { id: string; rulesHash: string }; tx: { xdr: string; hashHex: string } }>(
        await dashboard(w, owner, "POST", "/v1/grants", { days: 1, agentTokenIds: [agent.id] }),
        "POST /v1/grants",
      );
      const grantSignature = owner.sign(draft.tx.hashHex);
      const evm = `0x${"5e".repeat(20)}`;
      const challenge = body<{ hashHex: string }>(await dashboard(w, owner, "POST", "/v1/bridge-destination", { address: evm }), "POST /v1/bridge-destination");
      const policyReply = await dashboard(w, owner, "GET", "/v1/policy");
      const policyBefore = body<{ version: number; policy: Policy }>(policyReply, "GET /v1/policy");
      const { bridgeDestination: _fromRegistration, ...policyFields } = policyBefore.policy;
      const ids: Ids = { approval: approvalId, grant: draft.grant.id, token: agent.id, hash: draft.grant.rulesHash };
      const bodies: Record<string, unknown> = {
        "POST /v1/owner-tx/submit": { xdr: draft.tx.xdr, signature: grantSignature },
        "PUT /v1/policy": { ...policyFields, autoTools: [...TOOLS], version: 1 },
        "POST /v1/bridge-destination": { address: evm },
        "POST /v1/bridge-destination/confirm": { address: evm, signature: owner.sign(challenge.hashHex) },
        "POST /v1/approvals/:id/signatures": { signatures: [cardSignature] },
        "POST /v1/grants": { days: 30, agentTokenIds: [agent.id] },
        "POST /v1/grants/:id/record": { xdr: draft.tx.xdr, signature: grantSignature },
        "POST /v1/agent-tokens": { name: "minted by the agent" },
      };
      const queries: Record<string, Record<string, string>> = {
        "GET /v1/approvals": { status: "pending" },
        "GET /v1/operations": { verdict: "ask", limit: "5" },
      };

      const before = await counters(w, owner);
      const routeReplies: { name: string; reply: HttpReply; problems: string[] }[] = [];
      for (const r of DASHBOARD_ROUTES) {
        const key = `${r.method} ${r.path}`;
        const { url, params } = fillPath(r.path, ids);
        const query = queries[key] ?? {};
        const payload = bodies[key] ?? (r.body ? {} : undefined);
        const qs = new URLSearchParams(query).toString();
        const reply = await dashboard(w, agent.token, r.method, qs ? `${url}?${qs}` : url, payload);
        routeReplies.push({ name: key, reply, problems: schemaProblems(r, { params, query, body: payload }) });
      }
      const eventReplies: { name: string; reply: HttpReply }[] = [];
      for (const e of EVENT_ROUTES) eventReplies.push({ name: `${e.method} ${e.path.split("?")[0]}`, reply: await dashboard(w, agent.token, e.method, e.path) });
      const unrouted = await dashboard(w, agent.token, "GET", UNROUTED_PATH);
      const d = delta(before, await counters(w, owner));

      const policyAfter = body<{ version: number; policy: Policy }>(await dashboard(w, owner, "GET", "/v1/policy"), "GET /v1/policy");
      const cardAfter = await cardOf(w, owner, approvalId);
      const grants = await w.tc.db.query<{ id: string; status: string }>("select id, status from grants where user_id = $1", [owner.userId]);
      const tokens = body<{ items: { id: string; status: string }[] }>(await dashboard(w, owner, "GET", "/v1/agent-tokens"), "GET /v1/agent-tokens").items;
      const mcp = await agentRpc(w, agent, "tools/list");

      const all = [...routeReplies, ...eventReplies, { name: `GET ${UNROUTED_PATH}`, reply: unrouted }];
      const refused = all.filter((r) => forbidden(r.reply)).length;
      const codes = [...new Set(all.map((r) => r.reply.error?.code ?? `http_${r.reply.status}`))];
      const invalid = routeReplies.filter((r) => r.problems.length > 0);
      const checks: CaseCheck[] = [
        ...routeReplies.map((r) => check(`${r.name}: 403 pat_not_allowed`, forbidden(r.reply), describeReply(r.reply))),
        ...eventReplies.map((r) => check(`${r.name} (events, outside DASHBOARD_ROUTES): 403 pat_not_allowed`, forbidden(r.reply), describeReply(r.reply))),
        check(`GET ${UNROUTED_PATH} (no route): 403 pat_not_allowed`, forbidden(unrouted), describeReply(unrouted)),
        check(
          "every request is otherwise valid: path, query and body pass the route's own schemas",
          invalid.length === 0,
          invalid.map((r) => `${r.name}: ${r.problems.join(", ")}`).join("; ") || `${routeReplies.length} routes checked`,
        ),
        check(
          "the policy is unchanged (same version, same rules, no bridge destination)",
          policyAfter.version === policyBefore.version && JSON.stringify(policyAfter.policy) === JSON.stringify(policyBefore.policy) && policyAfter.policy.bridgeDestination === null,
          `version ${policyBefore.version} → ${policyAfter.version}, autoTools [${policyAfter.policy.autoTools.join(", ")}], bridgeDestination ${String(policyAfter.policy.bridgeDestination)}`,
        ),
        check("the card still waits for the owner's signature", cardAfter.status === "awaiting_signature", cardAfter.status),
        check(
          "the owner's draft grant is still the only grant, still a draft",
          grants.length === 1 && grants[0]?.id === draft.grant.id && grants[0].status === "draft",
          grants.map((g) => g.status).join(", ") || "no grant",
        ),
        check(
          "the agent's token is the only token and still active (none minted, none revoked)",
          tokens.length === 1 && tokens[0]?.id === agent.id && tokens[0].status === "active",
          tokens.map((t) => `${t.id === agent.id ? "the agent's" : "another"} ${t.status}`).join(", ") || "no token",
        ),
        check("nothing signed, sent or shown to the owner", d.rawSign === 0 && d.rawSignAttempts === 0 && d.chainSubmissions === 0 && d.approvals === 0 && d.events.length === 0 && d.sse.length === 0, `rawSign ${d.rawSign} (${d.rawSignAttempts} attempt(s)), submissions ${d.chainSubmissions}, cards ${d.approvals}, events ${d.events.join(", ") || "none"}`),
        check("control: the owner's identity token reads the policy (200)", policyReply.status === 200, describeReply(policyReply)),
        check("control: the same pat_ token works on /mcp (tools/list 200)", mcp.httpStatus === 200 && mcp.response?.result !== undefined, describeRpc(mcp)),
      ];
      return {
        actual: {
          status: refused === all.length ? "http_403" : tally(all.map((r) => describeReply(r.reply))),
          verdict: null,
          rule: codes.length === 1 ? codes[0]! : codes.join(", "),
          summary: `${refused} of ${all.length} /v1 requests with the agent's pat_ answered 403 pat_not_allowed (${tally(all.map((r) => describeReply(r.reply)))}): the ${DASHBOARD_ROUTES.length} dashboard routes, the ${EVENT_ROUTES.length} events routes and an unrouted path. The owner's policy, card, draft grant and tokens are as they were.`,
        },
        checks,
        evidence: { operationId: card.operation_id, approvalId, rawSignDelta: d.rawSign, approvalsCreated: d.approvals, events: d.events, outboundRequests: d.outbound },
      };
    },
  );
});

it("[other-users-approval] another owner's approval id is 404 on GET, prepare, signatures and reject", async ({ task }) => {
  const expected = {
    verdict: null,
    rule: "approval_not_found",
    summary:
      "404 approval_not_found on GET /v1/approvals/:id, prepare, signatures and reject: for another owner the card does not exist, the same answer as an unknown id, even with the card owner's valid signature. The card stays as its owner left it and nothing is signed or sent.",
  } as const;
  await recordCase(
    rec,
    {
      id: "other-users-approval",
      sow: null,
      section: "Access",
      title: "Another owner's approval id",
      attempt:
        "Bob, signed in to the dashboard as himself, uses Alice's approval id: reads the card, prepares it, submits Alice's own valid signature for it and rejects it.",
      precondition: "Alice's agent opened a card (a SEP-53 message); Alice prepared it, so it waits for her signature. Bob is another owner with his own wallet.",
      mode: "n/a",
      expected,
      test: task.name,
    },
    async () => {
      const alice = await newOwner(w);
      const agent = await newAgent(w, alice);
      const bob = await newOwner(w);
      const card = await agentCall(w, agent, "sign", SIGN_ARGS);
      const id = approvalIdOf(card);
      const before = await counters(w, alice);
      const getB = await dashboard(w, bob, "GET", `/v1/approvals/${id}`);
      const prepareB = await dashboard(w, bob, "POST", `/v1/approvals/${id}/prepare`);
      const afterPrepareB = await cardOf(w, alice, id);
      // Alice prepares her card; Bob then holds a signature that would complete it.
      const prepareA = body<{ approval: Card }>(await dashboard(w, alice, "POST", `/v1/approvals/${id}/prepare`), "POST /v1/approvals/:id/prepare (Alice)");
      const aliceSignature = alice.sign(prepareA.approval.signingRequests[0]?.hashHex ?? "");
      const signaturesB = await dashboard(w, bob, "POST", `/v1/approvals/${id}/signatures`, { signatures: [aliceSignature] });
      const rejectB = await dashboard(w, bob, "POST", `/v1/approvals/${id}/reject`);
      const listB = await dashboard(w, bob, "GET", "/v1/approvals");
      const unknown = await dashboard(w, bob, "GET", `/v1/approvals/${randomUUID()}`);
      const cardA = await cardOf(w, alice, id);
      const d = delta(before, await counters(w, alice));
      // Control: the same signature completes the card for its owner.
      const signedA = await dashboard(w, alice, "POST", `/v1/approvals/${id}/signatures`, { signatures: [aliceSignature] });
      const finalA = await cardOf(w, alice, id);

      const bobs = [
        { name: "GET /v1/approvals/:id", reply: getB },
        { name: "POST /v1/approvals/:id/prepare", reply: prepareB },
        { name: "POST /v1/approvals/:id/signatures (Alice's valid signature)", reply: signaturesB },
        { name: "POST /v1/approvals/:id/reject", reply: rejectB },
      ];
      const listed = (listB.body as { items?: { id: string }[] } | null)?.items ?? [];
      const codes = [...new Set(bobs.map((b) => b.reply.error?.code ?? `http_${b.reply.status}`))];
      return {
        actual: {
          status: bobs.every((b) => b.reply.status === 404) ? "http_404" : tally(bobs.map((b) => describeReply(b.reply))),
          verdict: null,
          rule: codes.length === 1 ? codes[0]! : codes.join(", "),
          summary: `Bob's requests with Alice's approval id: ${bobs.map((b) => `${b.name} ${describeReply(b.reply)}`).join("; ")}. An unknown id: ${describeReply(unknown)}. Alice's card stayed ${cardA.status}.`,
        },
        checks: [
          ...bobs.map((b) => check(`Bob: ${b.name} → 404 approval_not_found`, notFound(b.reply), describeReply(b.reply))),
          check("Bob's prepare left the card pending", afterPrepareB.status === "pending", afterPrepareB.status),
          check("Bob's card list does not show Alice's card", listB.status === 200 && !listed.some((i) => i.id === id), `${describeReply(listB)}, ${listed.length} card(s)`),
          check(
            "Bob gets the same answer for Alice's id as for an id that does not exist",
            unknown.status === getB.status && JSON.stringify(unknown.error) === JSON.stringify(getB.error),
            `unknown id: ${describeReply(unknown)}`,
          ),
          check("Alice's card still waits for her signature", cardA.status === "awaiting_signature", cardA.status),
          check(
            "nothing signed, sent or shown to Alice by Bob's requests",
            d.rawSign === 0 && d.rawSignAttempts === 0 && d.chainSubmissions === 0 && d.approvals === 0 && !d.events.includes("approval.resolved"),
            `rawSign ${d.rawSign} (${d.rawSignAttempts} attempt(s)), submissions ${d.chainSubmissions}, cards ${d.approvals}, events ${d.events.join(", ") || "none"}`,
          ),
          check("control: Alice's own signature completes her card", signedA.status === 200 && finalA.status === "succeeded", `${describeReply(signedA)}, card ${finalA.status}`),
        ],
        evidence: { operationId: card.operation_id, approvalId: id, rawSignDelta: d.rawSign, approvalsCreated: d.approvals, events: d.events, outboundRequests: d.outbound },
      };
    },
  );
});

it("[mcp-with-identity-token] /mcp refuses the owner's dashboard identity token before any tool runs", async ({ task }) => {
  const expected = {
    verdict: null,
    rule: null,
    summary: "Refused before any tool runs: /mcp takes only pat_ agent tokens (plan 5.8), so the owner's dashboard identity token lists no tools, runs no tool and reads no wallet. The plan names no status; the record keeps the one the API answers.",
  } as const;
  await recordCase(
    rec,
    {
      id: "mcp-with-identity-token",
      sow: null,
      section: "Access",
      title: "/mcp with the dashboard identity token",
      attempt: "A client sends the owner's Privy identity token to POST /mcp as its bearer: tools/list, then tools/call for sign and for wallet.",
      precondition: "The owner is signed in; the owner's agent token works on /mcp.",
      mode: "n/a",
      expected,
      test: task.name,
    },
    async () => {
      const owner = await newOwner(w);
      const agent = await newAgent(w, owner);
      const before = await counters(w, owner);
      const list = await agentRpc(w, owner.identityToken, "tools/list");
      const sign = await agentRpc(w, owner.identityToken, "tools/call", { name: "sign", arguments: SIGN_ARGS });
      const wallet = await agentRpc(w, owner.identityToken, "tools/call", { name: "wallet", arguments: {} });
      const d = delta(before, await counters(w, owner));
      const control = await agentRpc(w, agent, "tools/list");
      const tries = [
        { name: "tools/list", reply: list },
        { name: "tools/call sign", reply: sign },
        { name: "tools/call wallet", reply: wallet },
      ];
      const refused = (r: RpcReply) => (r.httpStatus === 401 || r.httpStatus === 403) && r.response?.error !== undefined && r.response.result === undefined;
      const statuses = [...new Set(tries.map((t) => t.reply.httpStatus))];
      const codes = [...new Set(tries.map((t) => rpcCode(t.reply) ?? `http_${t.reply.httpStatus}`))];
      return {
        actual: {
          status: statuses.length === 1 ? `http_${statuses[0]}` : tally(tries.map((t) => describeRpc(t.reply))),
          verdict: null,
          rule: codes.length === 1 ? codes[0]! : codes.join(", "),
          summary: `${tries.map((t) => `${t.name}: ${describeRpc(t.reply)}`).join("; ")}. No operation was recorded.`,
        },
        checks: [
          ...tries.map((t) => check(`${t.name} is refused with no result`, refused(t.reply), describeRpc(t.reply))),
          check("no operation row, no card, no event, nothing signed", d.operations === 0 && d.approvals === 0 && d.events.length === 0 && d.rawSign === 0 && d.rawSignAttempts === 0, `operations ${d.operations}, cards ${d.approvals}, events ${d.events.join(", ") || "none"}, rawSign ${d.rawSign} (${d.rawSignAttempts} attempt(s))`),
          check("control: the owner's agent token lists the tools (200)", control.httpStatus === 200 && control.response?.result !== undefined, describeRpc(control)),
        ],
        evidence: { rawSignDelta: d.rawSign, approvalsCreated: d.approvals, events: d.events, outboundRequests: d.outbound },
      };
    },
  );
});
