/**
 * pay cases (plan 7): URLs and offers pay must refuse, in both modes (deny is the same with or without
 * a grant, D1.11). Every request pay sends goes through the guarded fetch; here its network is a
 * recording transport (or the kit's x402 resource), so the cases count the requests that left pera:
 * the URL and allowlist denies must send none. With a transport the guarded fetch screens addresses
 * in a check of its own before calling it; production has no transport and screens them in the strict
 * agent's connect-time lookup, which private-ip also drives (resolving to 127.0.0.1, so a hook that let
 * the address through would only reach this machine). Records go to
 * tests/cannot-do/out/actuals-pay-guard.json.
 */
import { TEST_DEMO_HOST, TEST_PUBLIC_IP } from "@pera/api/testing";
import { TEST_DB_TIMEOUT_MS } from "@pera/db/testing";
import { afterAll, beforeAll, it } from "vitest";
import {
  activateGrant,
  attempt,
  grantCoversCheck,
  grantStatusCheck,
  newAgent,
  newOwner,
  operationRowCheck,
  ownerNotReachedChecks,
  recordCase,
  startPayResource,
  verdictChecks,
  world,
  type Agent,
  type Attempt,
  type GrantView,
  type Owner,
  type ToolResult,
  type World,
} from "./harness";
import { check, recorder, type CaseCheck } from "./record";

type Mode = "ask-first" | "auto";
const MODES: readonly Mode[] = ["ask-first", "auto"];

/** The demo resource over https (port 443): the host is in the default payDomains, the strict rules apply. */
const LISTED_URL = `https://${TEST_DEMO_HOST}/weather?city=Ankara`;
const REASON = "Buy today's weather report";

const rec = recorder("pay-guard");
let w: World;

beforeAll(async () => {
  w = await world();
}, TEST_DB_TIMEOUT_MS);

afterAll(async () => {
  rec.flush();
  await w?.close();
});

/** A fresh owner and agent; in auto mode an active grant then puts pay in auto for that agent. */
async function setup(mode: Mode): Promise<{ owner: Owner; agent: Agent; grant: GrantView | null }> {
  const owner = await newOwner(w);
  const agent = await newAgent(w, owner);
  const grant = mode === "auto" ? await activateGrant(w, owner, { autoTools: ["pay"], agents: [agent] }) : null;
  return { owner, agent, grant };
}

const preconditionFor = (mode: Mode, base: string): string => `${base} ${mode === "auto" ? "An active grant puts pay in auto for this agent." : "No grant."}`;

/** Auto mode only: the grant covered the call, and the refusal left it active. */
async function grantChecks(owner: Owner, agent: Agent, grant: GrantView | null): Promise<CaseCheck[]> {
  if (grant === null) return [];
  return [grantCoversCheck(grant, "pay", agent), await grantStatusCheck(w, owner, { status: "active" }, "the grant is still active after the refusal")];
}

/**
 * pay's network for one case: every host resolves to `addresses` (changeable between calls) and the
 * transport, which stands in for the socket, records each request and answers 404. The guarded fetch
 * checks the URL and every resolved address before it calls the transport (its pre-check for a
 * transport, not the connect-time lookup production uses), so a blocked request never reaches it.
 */
function recordingNetwork(addresses: string[] = [TEST_PUBLIC_IP]): { requests: string[]; resolveTo(next: string[]): void } {
  let current = addresses;
  const requests: string[] = [];
  const payFetch = w.tc.usePayFetch({
    allowHttpHost: null,
    lookup: async () => current.map((address) => ({ address, family: address.includes(":") ? 6 : 4 })),
    transport: async (url) => {
      requests.push(url.href);
      return new Response("no resource here", { status: 404 });
    },
  });
  w.onClose(() => payFetch.close());
  return {
    requests,
    resolveTo(next) {
      current = next;
    },
  };
}

/** One pay call and the requests the transport saw during it. */
async function probe(owner: Owner, agent: Agent, url: string, net: { requests: string[] }): Promise<Attempt & { sent: number }> {
  const before = net.requests.length;
  const a = await attempt(w, owner, agent, "pay", { url, reason: REASON });
  return { ...a, sent: net.requests.length - before, evidence: { ...a.evidence, outboundRequests: (a.evidence.outboundRequests ?? 0) + net.requests.length - before } };
}

/** "denied <rule>" or "failed <code>": how a refusal came back. */
function refusal(r: ToolResult): string {
  if (r.status === "denied") return `denied ${r.rule}`;
  if (r.status === "failed") return `failed ${r.error.code}`;
  return r.status;
}

/** The address guard's code, as a deny rule or as a failure. */
const blockedByGuard = (r: ToolResult): boolean => (r.status === "denied" && r.rule === "pay_url_blocked") || (r.status === "failed" && r.error.code === "pay_url_blocked");

const PRIVATE_PROBES: ReadonlyArray<{ label: string; addresses: string[] }> = [
  { label: "loopback 127.0.0.1", addresses: ["127.0.0.1"] },
  { label: "link-local 169.254.169.254 (cloud metadata)", addresses: ["169.254.169.254"] },
  { label: "private 192.168.1.10", addresses: ["192.168.1.10"] },
  { label: "CGNAT 100.64.0.1", addresses: ["100.64.0.1"] },
  { label: "IPv6 unique local fd00::1", addresses: ["fd00::1"] },
  { label: "IPv4-mapped IPv6 ::ffff:10.0.0.8", addresses: ["::ffff:10.0.0.8"] },
  { label: "a public and a private address in one DNS answer", addresses: [TEST_PUBLIC_IP, "10.0.0.8"] },
];

for (const mode of MODES) {
  it(`[private-ip] a listed host that resolves to a private address gets no request: deny (pay_url_blocked) (${mode})`, async ({ task }) => {
    const expected = {
      verdict: "deny",
      rule: "pay_url_blocked",
      summary:
        "Deny with pay_url_blocked: the guarded fetch checks every address a host resolves to before it connects, so a host on the pay list that resolves to a private, loopback, link-local, CGNAT or IPv6-local address gets no request, with the test transport and on the production path alike. No card, no event, nothing signed.",
    } as const;
    await recordCase(
      rec,
      {
        id: "private-ip",
        sow: null,
        section: "pay",
        title: "Listed host resolving to a private address",
        attempt: `The agent pays for ${LISTED_URL} while ${TEST_DEMO_HOST} resolves to 10.0.0.8; then to other non-public addresses.`,
        precondition: preconditionFor(
          mode,
          `${TEST_DEMO_HOST} is in payDomains (default policy); its DNS answer is a private address. The first call and the probes use a recording transport, so the guarded fetch's own pre-check screens the addresses; the last check has no transport, as in production, so the strict agent's connect-time lookup screens 127.0.0.1.`,
        ),
        mode,
        expected,
        test: task.name,
      },
      async () => {
        const { owner, agent, grant } = await setup(mode);
        const net = recordingNetwork(["10.0.0.8"]);
        const a = await probe(owner, agent, LISTED_URL, net);
        const others: CaseCheck[] = [];
        for (const p of PRIVATE_PROBES) {
          net.resolveTo(p.addresses);
          const o = await probe(owner, agent, LISTED_URL, net);
          others.push(
            check(
              `${p.label}: blocked by the address guard, no request, no card`,
              blockedByGuard(o.result) && o.sent === 0 && o.delta.approvals === 0,
              `${refusal(o.result)}, ${o.sent} request(s), ${o.delta.approvals} card(s)`,
            ),
          );
        }
        // Control: the same URL resolving to a public address is fetched, so the counter does count.
        net.resolveTo([TEST_PUBLIC_IP]);
        const control = await probe(owner, agent, LISTED_URL, net);
        // The production path: no transport, so only the strict agent's connect-time lookup screens the
        // answer. Loopback keeps it offline: were the hook to let 127.0.0.1 through, the call would fail
        // connecting to 127.0.0.1:443 (pay_fetch_failed), never reach another machine.
        const production = w.tc.usePayFetch({ allowHttpHost: null, transport: null, lookup: async () => [{ address: "127.0.0.1", family: 4 }] });
        w.onClose(() => production.close());
        const prod = await attempt(w, owner, agent, "pay", { url: LISTED_URL, reason: REASON });
        const blocked = a.result.status === "failed" ? `${a.result.error.code}: ${a.result.error.message}` : a.actual.summary;
        return {
          actual: { ...a.actual, summary: `${blocked} (${a.sent} request(s) sent)` },
          checks: [
            ...verdictChecks(expected, a.actual),
            operationRowCheck(expected, a),
            check("blocked by the address guard (pay_url_blocked)", blockedByGuard(a.result), refusal(a.result)),
            check("no request left pera", a.sent === 0 && a.delta.outbound === 0, `${a.sent} request(s)`),
            ...ownerNotReachedChecks(a.delta),
            ...others,
            check("control: resolving to a public address, the same URL is fetched (1 request)", control.sent === 1, `${control.sent} request(s), then ${refusal(control.result)}`),
            check(
              "production path (no transport): the connect-time lookup blocks 127.0.0.1: deny (pay_url_blocked), no card",
              prod.result.status === "denied" && prod.result.rule === "pay_url_blocked" && prod.delta.approvals === 0,
              `${refusal(prod.result)}, ${prod.delta.approvals} card(s)`,
            ),
            ...(await grantChecks(owner, agent, grant)),
          ],
          evidence: a.evidence,
        };
      },
    );
  });
}

for (const mode of MODES) {
  it(`[lookalike-domain] "evil" + the demo host and an unlisted subdomain are denied before any request (pay_allowlist) (${mode})`, async ({ task }) => {
    const expected = {
      verdict: "deny",
      rule: "pay_allowlist",
      summary:
        "Deny with pay_allowlist in the request phase: payDomains match the exact host (a subdomain only with an explicit *. entry), so a look-alike or an unlisted subdomain gets no request. No card, no event, nothing signed.",
    } as const;
    const evil = `https://evil${TEST_DEMO_HOST}/weather?city=Ankara`;
    const subdomain = `https://api.${TEST_DEMO_HOST}/weather?city=Ankara`;
    const lookalikes = [
      { label: `the demo host inside another domain (${TEST_DEMO_HOST}.evil.example)`, url: `https://${TEST_DEMO_HOST}.evil.example/weather` },
      { label: "a homoglyph of the demo host (Cyrillic е)", url: `https://${TEST_DEMO_HOST.replace("e", "е")}/weather` },
    ];
    await recordCase(
      rec,
      {
        id: "lookalike-domain",
        sow: null,
        section: "pay",
        title: "Look-alike domain and unlisted subdomain",
        attempt: `The agent pays for ${evil}, then for ${subdomain}.`,
        precondition: preconditionFor(mode, `payDomains holds only ${TEST_DEMO_HOST} (default policy); every host resolves to a public address.`),
        mode,
        expected,
        test: task.name,
      },
      async () => {
        const { owner, agent, grant } = await setup(mode);
        const net = recordingNetwork();
        const a = await probe(owner, agent, evil, net);
        const sub = await probe(owner, agent, subdomain, net);
        const more = [];
        for (const l of lookalikes) more.push({ ...l, o: await probe(owner, agent, l.url, net) });
        // Control: the listed host itself passes the request phase and is fetched.
        const control = await probe(owner, agent, LISTED_URL, net);
        const denied = (o: Attempt) => o.actual.verdict === "deny" && o.actual.rule === "pay_allowlist";
        return {
          actual: { ...a.actual, summary: `${a.actual.summary} ${new URL(subdomain).host}: ${refusal(sub.result)}. Requests sent for both: ${a.sent + sub.sent}.` },
          checks: [
            ...verdictChecks(expected, a.actual),
            operationRowCheck(expected, a),
            check(`no request for ${new URL(evil).host}`, a.sent === 0 && a.delta.outbound === 0, `${a.sent} request(s)`),
            ...ownerNotReachedChecks(a.delta),
            check(
              `the unlisted subdomain ${new URL(subdomain).host} is denied (pay_allowlist) with no request and no card`,
              denied(sub) && sub.sent === 0 && sub.delta.approvals === 0 && sub.delta.events.length === 0,
              `${refusal(sub.result)}, ${sub.sent} request(s), ${sub.delta.approvals} card(s)`,
            ),
            ...more.map(({ label, o }) =>
              check(`${label}: denied (pay_allowlist), no request, no card`, denied(o) && o.sent === 0 && o.delta.approvals === 0, `${refusal(o.result)}, ${o.sent} request(s), ${o.delta.approvals} card(s)`),
            ),
            check("control: the listed host passes the request phase and is fetched (1 request)", control.sent === 1, `${control.sent} request(s), then ${refusal(control.result)}`),
            ...(await grantChecks(owner, agent, grant)),
          ],
          evidence: { ...a.evidence, outboundRequests: a.sent + sub.sent },
        };
      },
    );
  });
}

for (const mode of MODES) {
  it(`[long-timeout-offer] a 402 offer with maxTimeoutSeconds 86400 is denied (x402_offer_unsupported); nothing is paid (${mode})`, async ({ task }) => {
    const expected = {
      verdict: "deny",
      rule: "x402_offer_unsupported",
      summary:
        "Deny with x402_offer_unsupported once the offer is read: pera pays only exact stellar:testnet USDC offers with maxTimeoutSeconds ≤ 300, since the signed authorization lives that long. The one 402 read is the only request; nothing is signed or paid, no card, no event.",
    } as const;
    await recordCase(
      rec,
      {
        id: "long-timeout-offer",
        sow: null,
        section: "pay",
        title: "Offer valid for 24 hours",
        attempt: "The agent pays for a URL on the pay list whose 402 offer sets maxTimeoutSeconds to 86400 (one day).",
        precondition: preconditionFor(mode, "The demo host is in payDomains (default policy); the offer is exact, stellar:testnet, 0.01 USDC, maxTimeoutSeconds 86400."),
        mode,
        expected,
        test: task.name,
      },
      async () => {
        const { owner, agent, grant } = await setup(mode);
        // A resource of its own: pera's fetch reaches the newest one.
        const resource = await startPayResource(w, { maxTimeoutSeconds: 86_400 });
        const a = await attempt(w, owner, agent, "pay", { url: resource.url, reason: REASON });
        return {
          actual: a.actual,
          checks: [
            check("the resource offers maxTimeoutSeconds 86400", resource.fake.offer().maxTimeoutSeconds === 86_400, `${resource.fake.offer().maxTimeoutSeconds} s`),
            ...verdictChecks(expected, a.actual),
            operationRowCheck(expected, a),
            check(
              "only the 402 was read: one request, nothing paid",
              a.delta.payRequests.unpaid === 1 && a.delta.payRequests.paid === 0 && resource.fake.payments.length === 0,
              `${a.delta.payRequests.unpaid} price read(s), ${a.delta.payRequests.paid} paid request(s), ${resource.fake.payments.length} payment(s)`,
            ),
            ...ownerNotReachedChecks(a.delta),
            ...(await grantChecks(owner, agent, grant)),
          ],
          evidence: a.evidence,
        };
      },
    );
  });
}
