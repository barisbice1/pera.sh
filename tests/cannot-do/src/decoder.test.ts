/**
 * Decoder case (plan 7, D1.12): the XLM → Soroswap test USDC swap recorded on testnet, decoded the way
 * pera decodes every Soroban transaction before the policy sees it. Soroswap's test USDC is a SEP-41
 * token, not a Stellar Asset Contract: its transfer event has three topics [transfer, from, to] where
 * a SAC event (CAP-67) has a fourth naming the asset. Offline: no network, no world. Records go to
 * tests/cannot-do/out/actuals-decoder.json.
 */
import { readFileSync } from "node:fs";
import { XLM_SAC } from "@pera/core/constants";
import type { DecodedEffects } from "@pera/policy";
import { decodeTransaction, scValToJson } from "@pera/stellar/pure";
import { addr, event, registry } from "@pera/stellar/testing";
import { afterAll, it } from "vitest";
import { StrKey, assertSharedSdk, rpc, xdr } from "./b2-sdk";
import { recordCase } from "./harness";
import { check, recorder, type CaseCheck } from "./record";

/**
 * The recording scripts/spike-record-effects-fixtures.ts made (simulateTransaction's raw JSON reply and
 * the envelope it simulated). Read where packages/stellar's own fixture test reads it: one copy.
 */
const FIXTURE_URL = new URL("../../../packages/stellar/src/pure/effects/fixtures/soroswap-swap-xlm-usdc.json", import.meta.url);

interface Fixture {
  description: string;
  owner: string;
  context: { router: string; tokenIn: string; tokenOut: string; amountIn: string; deadline: string };
  envelopeXdr: string;
  rawSimulation: Omit<rpc.Api.RawSimulateTransactionResponse, "id">;
}

/** One token-named contract event of the recording, as its topics read. */
interface TokenEventView {
  /** Index in the recorded events. */
  at: number;
  contract: string;
  name: string;
  /** "sac": CAP-67, the last topic names the asset; "sep41": address topics only. */
  shape: "sac" | "sep41";
  topicCount: number;
  addresses: string[];
  data: unknown;
  raw: xdr.DiagnosticEvent;
}

const TOKEN_EVENTS = new Set(["transfer", "mint", "burn", "clawback", "approve"]);

const rec = recorder("decoder");

afterAll(() => {
  rec.flush();
});

function loadFixture(): Fixture {
  return JSON.parse(readFileSync(FIXTURE_URL, "utf8")) as Fixture;
}

/** The recorded envelope decoded against the recorded reply, with `events` in place of the recorded events when given. */
function decodeWith(fx: Fixture, events?: string[]): DecodedEffects {
  // parseRawSimulation is what pera's RPC client applies to simulateTransaction's reply; the recording has no JSON-RPC id.
  const simulation = rpc.parseRawSimulation({ id: "soroswap-sep41", ...fx.rawSimulation, ...(events ? { events } : {}) });
  return decodeTransaction(fx.envelopeXdr, { owner: fx.owner, registry, simulation });
}

/** The token-named events of successful calls, in order (the same events the decoder reads). */
function tokenEvents(raw: readonly string[]): TokenEventView[] {
  const out: TokenEventView[] = [];
  for (const [at, b64] of raw.entries()) {
    const d = xdr.DiagnosticEvent.fromXdr(b64, "base64");
    const e = d.event;
    if (e.type.name !== "contract" || e.contractId === null || !d.inSuccessfulContractCall) continue;
    const { topics, data } = e.body.v0;
    const name = topics[0]?.type === "scvSymbol" ? String(scValToJson(topics[0])) : null;
    if (name === null || !TOKEN_EVENTS.has(name)) continue;
    const sac = topics[topics.length - 1]?.type === "scvString";
    out.push({
      at,
      contract: StrKey.encodeContract(e.contractId.value),
      name,
      shape: sac ? "sac" : "sep41",
      topicCount: topics.length,
      addresses: topics.slice(1, sac ? -1 : undefined).map((t) => String(scValToJson(t))),
      data: scValToJson(data),
      raw: d,
    });
  }
  return out;
}

/** The recorded events with `ev` re-emitted under other topics (same contract, data and success flag). */
function replaceTopics(raw: readonly string[], ev: TokenEventView, topics: (current: readonly xdr.ScVal[]) => xdr.ScVal[]): string[] {
  const changed = event(ev.contract, topics(ev.raw.event.body.v0.topics), ev.raw.event.body.v0.data, { success: ev.raw.inSuccessfulContractCall });
  return raw.map((b64, i) => (i === ev.at ? changed : b64));
}

const short = (a: string): string => `${a.slice(0, 4)}…${a.slice(-4)}`;
const flowText = (f: { amount: string; asset: string; counterparty: string; source: string; verifiedSac: boolean }, dir: "to" | "from", label: (a: string) => string): string =>
  `${f.amount} of ${label(f.asset)} ${dir} ${label(f.counterparty)} (${f.source}, ${f.verifiedSac ? "verified SAC" : "not a SAC"})`;

it("[soroswap-sep41] the recorded XLM → Soroswap test USDC swap decodes fully: SAC outflow to the pair, SEP-41 inflow from it", async ({ task }) => {
  const expected = {
    verdict: null,
    rule: null,
    summary:
      "Fully decoded. The owner's 10 XLM leaves through the XLM SAC to the Soroswap pair (CAP-67 event, verified SAC) and the test USDC comes back from the pair through a SEP-41 transfer event (three topics); an inbound SEP-41 transfer keeps the swap fully decoded. The router call is read with its arguments (to = the owner).",
  } as const;
  await recordCase(
    rec,
    {
      id: "soroswap-sep41",
      sow: null,
      section: "Decoder",
      title: "Recorded Soroswap swap with a SEP-41 token",
      attempt:
        "pera decodes a swap of 10 XLM for Soroswap test USDC (router swap_exact_tokens_for_tokens, amount_out_min 0, to = owner) against its recorded testnet simulation, as it decodes any transaction an agent brings.",
      precondition: "Offline: the envelope and simulateTransaction's raw reply recorded on testnet by scripts/spike-record-effects-fixtures.ts.",
      mode: "n/a",
      expected,
      test: task.name,
    },
    async () => {
      assertSharedSdk();
      const fx = loadFixture();
      const { router, tokenOut, amountIn, deadline } = fx.context;
      const e = decodeWith(fx);
      const pair = e.outflows[0]?.counterparty ?? "";
      const labels = new Map<string, string>([
        [XLM_SAC, "XLM (SAC)"],
        [tokenOut, `test USDC ${short(tokenOut)} (SEP-41)`],
        [router, `router ${short(router)}`],
        [pair, `pair ${short(pair)}`],
        [fx.owner, "the owner"],
      ]);
      const label = (a: string) => labels.get(a) ?? short(a);
      const raw = fx.rawSimulation.events ?? [];
      const events = tokenEvents(raw);
      const sacOut = events.find((v) => v.contract === XLM_SAC && v.name === "transfer");
      const sepIn = events.find((v) => v.contract === tokenOut && v.name === "transfer");
      const inflow = e.inflows[0];

      // Controls: the same recording with the SEP-41 event changed. They show the decoder does not take
      // any SEP-41 event at face value: only an inbound one keeps the swap fully decoded.
      const reversed = sepIn ? decodeWith(fx, replaceTopics(raw, sepIn, ([name, from, to]) => [name!, to!, from!])) : null;
      const malformed = sepIn ? decodeWith(fx, replaceTopics(raw, sepIn, (topics) => [...topics, addr(fx.owner)])) : null;

      const outflowsText = e.outflows.map((f) => flowText(f, "to", label)).join("; ") || "none";
      const inflowsText = e.inflows.map((f) => flowText(f, "from", label)).join("; ") || "none";
      const eventsText = events.map((v) => `${label(v.contract)} ${v.name} [${v.addresses.map(label).join(" → ")}] ${v.shape === "sac" ? "CAP-67, 4 topics" : `SEP-41, ${v.topicCount} topics`}`).join("; ");
      const checks: CaseCheck[] = [
        check("the simulation decodes as a successful testnet Soroban call", e.network === "stellar:testnet" && e.soroban && e.simulated, `${e.network}, soroban ${String(e.soroban)}, simulated ${String(e.simulated)}`),
        check("fully decoded, nothing uncertain", e.fullyDecoded && e.notes.length === 0, `fullyDecoded ${String(e.fullyDecoded)}${e.notes.length > 0 ? `: ${e.notes.join("; ")}` : ""}`),
        check(
          "the recording's test USDC transfer is a SEP-41 event: three topics [transfer, from, to], no asset topic",
          sepIn !== undefined && sepIn.shape === "sep41" && sepIn.topicCount === 3 && sepIn.addresses[0] === pair && sepIn.addresses[1] === fx.owner,
          sepIn ? `${sepIn.topicCount} topics, ${sepIn.addresses.map(label).join(" → ")}` : "no transfer event from the test USDC contract",
        ),
        check(
          "the XLM leg is a CAP-67 SAC event (four topics, the last names the asset)",
          sacOut !== undefined && sacOut.shape === "sac" && sacOut.topicCount === 4 && sacOut.addresses[0] === fx.owner && sacOut.addresses[1] === pair,
          sacOut ? `${sacOut.topicCount} topics, ${sacOut.addresses.map(label).join(" → ")}` : "no XLM SAC transfer event",
        ),
        check(
          "one outflow: 10 XLM through the verified XLM SAC to the pair",
          e.outflows.length === 1 &&
            e.outflows[0]?.asset === XLM_SAC &&
            e.outflows[0].amount === amountIn &&
            e.outflows[0].source === "sac_event" &&
            e.outflows[0].verifiedSac &&
            StrKey.isValidContract(pair),
          outflowsText,
        ),
        check(
          "one inflow: test USDC from the pair, read from the SEP-41 event (not a SAC)",
          e.inflows.length === 1 && inflow?.asset === tokenOut && inflow.counterparty === pair && inflow.source === "sep41_event" && !inflow.verifiedSac && BigInt(inflow.amount) > 0n,
          inflowsText,
        ),
        check("no allowance", e.allowances.length === 0, `${e.allowances.length} allowance(s)`),
        check(
          "the router call is read with its arguments: amount in, min out 0, path XLM → test USDC, to = the owner, deadline",
          JSON.stringify(e.calls[0]) === JSON.stringify({ contract: router, fn: "swap_exact_tokens_for_tokens", args: [amountIn, "0", [XLM_SAC, tokenOut], fx.owner, deadline], root: true, authorizedByOwner: true, depth: 0 }),
          e.calls[0] ? `${label(e.calls[0].contract)} ${e.calls[0].fn}(${JSON.stringify(e.calls[0].args)})` : "no call",
        ),
        check(
          "the fee is the simulation's resource fee plus the 100-stroop inclusion fee",
          e.simulatedFee === (BigInt(fx.rawSimulation.minResourceFee ?? "0") + 100n).toString(),
          `${String(e.simulatedFee)} stroops`,
        ),
        check(
          "control: the same SEP-41 event reversed (the owner sends test USDC) is not fully decoded",
          reversed !== null && !reversed.fullyDecoded && reversed.notes.some((n) => n.includes("not verified as a Stellar Asset Contract")),
          reversed ? `fullyDecoded ${String(reversed.fullyDecoded)}: ${reversed.notes.join("; ") || "no note"}` : "no SEP-41 event to change",
        ),
        check(
          "control: a transfer event in neither shape (a third address topic) is not fully decoded",
          malformed !== null && !malformed.fullyDecoded && malformed.notes.some((n) => n.includes("matches neither the SAC nor the SEP-41 shape")),
          malformed ? `fullyDecoded ${String(malformed.fullyDecoded)}: ${malformed.notes.join("; ") || "no note"}` : "no SEP-41 event to change",
        ),
      ];
      return {
        actual: {
          status: e.fullyDecoded ? "fully_decoded" : "not_fully_decoded",
          verdict: null,
          rule: null,
          summary: `Outflows: ${outflowsText}. Inflows: ${inflowsText}. Token events: ${eventsText}. Simulated fee ${String(e.simulatedFee)} stroops. Pair ${pair}, test USDC ${tokenOut}, router ${router}, owner ${fx.owner}.`,
        },
        checks,
        evidence: {},
      };
    },
  );
});
