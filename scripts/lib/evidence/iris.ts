/**
 * Circle's attestation of a burn (Iris sandbox): the message Iris signed must name the registered
 * EVM address as mint recipient, Base Sepolia as destination and the owner as sender.
 */
import { checkMessage, formatProblems, irisMessagesUrl, parseCctpMessage } from "@pera/cctp";
import { CCTP } from "@pera/core/constants";
import { isPeraError } from "@pera/core/errors";
import type { Hex } from "viem";
import { z } from "zod";
import { fail, pass, shortHash, type CheckResult } from "./checks";
import type { BridgeEntry } from "./schema";

/** The Iris messages URL the manifest must link for a burn (source domain 27, hash without 0x). */
export const irisUrlFor = (burnHash: string): string => irisMessagesUrl(CCTP.stellarDomain, burnHash);

const IrisBodySchema = z.looseObject({
  messages: z.array(
    z.looseObject({
      status: z.string(),
      message: z.string().nullish(),
      attestation: z.string().nullish(),
      destinationMintTxHash: z.string().nullish(),
    }),
  ),
});

type IrisMessage = z.output<typeof IrisBodySchema>["messages"][number];

function attested(body: unknown): { message: IrisMessage | null; problem: string | null } {
  const parsed = IrisBodySchema.safeParse(body);
  if (!parsed.success) return { message: null, problem: "unexpected Iris response" };
  const msgs = parsed.data.messages;
  if (msgs.length === 0) return { message: null, problem: "Iris lists no message for this burn" };
  if (msgs.length > 1) return { message: null, problem: `Iris lists ${msgs.length} messages for this burn; a pera burn has one` };
  return { message: msgs[0]!, problem: null };
}

/** The attested message (lower-case 0x-hex) when Iris has completed it, else null. */
export function attestedMessage(body: unknown): Hex | null {
  const { message } = attested(body);
  if (!message || message.status !== "complete" || !message.message || !/^0x(?:[0-9a-fA-F]{2})+$/.test(message.message)) return null;
  return message.message.toLowerCase() as Hex;
}

/** The manifest links exactly this burn's Iris messages URL. */
export function irisLinkMatches(entry: BridgeEntry): boolean {
  try {
    return new URL(entry.bridge.iris).href === new URL(irisUrlFor(entry.hash)).href;
  } catch {
    return false;
  }
}

/**
 * Checks Iris's answer for the burn. `body` null means Iris answered 404 (it has not seen the burn).
 * Every field pera fixes in its burns is compared (checkMessage), the mint recipient against the
 * registered address and the sender against the owner; Iris's own record of the mint must be the
 * manifest's mint when Iris reports one.
 */
export function checkIris(entry: BridgeEntry, body: unknown | null): CheckResult {
  if (!irisLinkMatches(entry)) return fail("iris", `the Iris link is not this burn's messages URL (${irisUrlFor(entry.hash)})`);
  if (body === null) return fail("iris", "Iris has no message for this burn (HTTP 404)");
  const { message, problem } = attested(body);
  if (!message) return fail("iris", problem ?? "no message");
  if (message.status !== "complete") return fail("iris", `Iris status is ${message.status}, not complete`);
  const hex = attestedMessage(body);
  if (!hex) return fail("iris", "Iris marks the message complete but gives no message bytes");
  let problems: string;
  try {
    const parsed = parseCctpMessage(hex);
    const result = checkMessage(parsed, { destinationDomain: CCTP.baseSepoliaDomain, mintRecipient: entry.bridge.evm_address, messageSender: entry.owner });
    problems = result.ok ? "" : formatProblems(result.problems);
  } catch (e) {
    return fail("iris", `the attested message does not parse${isPeraError(e) ? ` (${e.code})` : ""}`);
  }
  if (problems) return fail("iris", `the attested message differs from the burn: ${problems}`);
  const mint = message.destinationMintTxHash?.toLowerCase() ?? null;
  if (mint && mint !== entry.bridge.mint) return fail("iris", `Iris records the mint ${mint}, the manifest says ${entry.bridge.mint}`);
  return pass(
    "iris",
    `attested ${CCTP.stellarDomain} → ${CCTP.baseSepoliaDomain}, mint recipient ${entry.bridge.evm_address}, sender the owner${mint ? `, mint ${shortHash(mint)} as Iris records it` : ""}`,
  );
}
