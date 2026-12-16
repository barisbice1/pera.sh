/**
 * What plan 10 expects the manifest to prove, item by item, and the SOW gaps (G1-G6) each item
 * carries. docs/evidence.md lists every item, present or missing, so a reviewer reading the SOW sees
 * the deviation next to the evidence it affects (plan 2: "each deviation is also named next to the
 * related evidence").
 */
import { TOOLS, type Tool } from "@pera/core/types";
import { failedChecks, type EvidenceReport } from "./checks";
import { bridgeEntryOfMint, type Deviation, type Entry, type EvidenceManifest, type LinkKind } from "./schema";

/** One-line statements of the gaps, from plan 2. */
export const DEVIATION_TEXT: Record<Deviation, string> = {
  G1: "Privy's addSigners shows no consent screen of its own: the consent screen is pera's, and Privy's authorization is the wallet update the owner's browser session signs.",
  G2: "pera cannot remove its own signer from Privy at expiry: it stops sending signing requests, and the signer is removed with removeSigners when the owner returns to the dashboard.",
  G3: "The relayer holds a second key: a Base Sepolia gas key, with no user funds and no Stellar signing power.",
  G4: "pera.sh started from a fresh repository, so the key-holding code was deleted in the hackathon repository; the hackathon deploy was deleted, not stopped.",
  G5: "raw_sign does not depend on the network: the owner's G address is valid on mainnet too, so it must never hold mainnet funds.",
  G6: "Privy can exchange a user's access token for their signing key, so the dashboard never sends pera the access token.",
};

export interface CoverageItem {
  key: string;
  label: string;
  sow: string;
  deviations: Deviation[];
  matches: (entry: Entry, manifest: EvidenceManifest) => boolean;
}

const isTool = (e: Entry, mode: "ask" | "auto", tool: Tool): boolean =>
  e.type === "tx" && e.mode === mode && e.tool === tool && (tool !== "swap" || e.route === "soroswap");
const isLink = (kind: LinkKind) => (e: Entry) => e.type === "link" && e.kind === kind;
const isMint = (mode: "ask" | "auto") => (e: Entry, m: EvidenceManifest) =>
  e.type === "tx" && e.mode === "relayer" && bridgeEntryOfMint(m.entries, e)?.mode === mode;
/** The grant record: an owner manage_data whose pera.grant value the grant_value check compares with rules_hash. */
const isGrantRecord = (e: Entry): boolean => e.type === "tx" && e.mode === "owner" && e.expect.op === "manage_data" && e.rules_hash !== undefined;
const toolLabel = (tool: Tool): string => (tool === "swap" ? "swap (Soroswap)" : tool === "bridge" ? "bridge burn" : tool);

/**
 * The rows of the plan 10 evidence table, in its order. A row matches entries by kind; what makes an
 * entry proof is that its checks pass (the trustline check for the trustline, grant_value for the
 * grant record), which coverage() reads from the report.
 */
export const COVERAGE_ITEMS: readonly CoverageItem[] = [
  { key: "trustline", label: "USDC trustline, the owner's first signed transaction", sow: "Week 1", deviations: [], matches: (e) => e.type === "tx" && e.mode === "owner" && e.expect.op === "change_trust" },
  { key: "gate", label: "Day-1 gate: signer transaction and Privy responses", sow: "Week 1", deviations: [], matches: (e) => e.type === "tx" && e.mode === "spike" },
  ...TOOLS.map((tool) => ({ key: `ask-${tool}`, label: `ask: ${toolLabel(tool)}`, sow: "D2, O6", deviations: [], matches: (e: Entry) => isTool(e, "ask", tool) })),
  { key: "mint-ask", label: "mint after an ask bridge", sow: "D2.6", deviations: ["G3"], matches: isMint("ask") },
  { key: "grant", label: "grant record: manage_data pera.grant", sow: "D2.9", deviations: ["G1", "G2"], matches: isGrantRecord },
  ...TOOLS.map((tool) => ({ key: `auto-${tool}`, label: `auto: ${toolLabel(tool)}`, sow: "D2, O6", deviations: ["G1", "G2"] as Deviation[], matches: (e: Entry) => isTool(e, "auto", tool) })),
  { key: "mint-auto", label: "mint after an auto bridge", sow: "D2.6", deviations: ["G3"], matches: isMint("auto") },
  { key: "grant-expiry", label: "grant expiry (test report case 5; the signer goes with removeSigners when the owner returns)", sow: "D2.12, Week 3", deviations: ["G2"], matches: isLink("report") },
  { key: "signer-removal", label: "signer removal, then deny (test report case 6)", sow: "D2.16", deviations: [], matches: isLink("report") },
  { key: "d1-recording", label: "D1 screen recording", sow: "D1", deviations: ["G2"], matches: isLink("d1_recording") },
  { key: "deletion-commit", label: "hackathon deletion commit, grep, docs/hackathon.md, deleted deploy, no-custody", sow: "D1", deviations: ["G4"], matches: isLink("deletion_commit") },
  { key: "npm", label: "MCP server on npm", sow: "D2, D3.2", deviations: [], matches: isLink("npm") },
  { key: "demo", label: "public testnet demo", sow: "D3.1", deviations: [], matches: isLink("demo") },
  { key: "report", label: "test report", sow: "D3.4, O7", deviations: [], matches: isLink("report") },
  { key: "video", label: "video: one ask-first approval, one auto payment, hashes on screen", sow: "D3.5", deviations: [], matches: isLink("video") },
];

export interface CoverageRow {
  item: CoverageItem;
  /** Matching entries the report checked with no failed check: the proof. */
  entryIds: string[];
  /** Matching entries with a failed check: listed as failed, never as proof. */
  failedIds: string[];
}

export function coverage(manifest: EvidenceManifest, report: EvidenceReport): CoverageRow[] {
  // true: checked, nothing failed. An entry the report does not hold proves nothing either.
  const passed = new Map(report.results.map((r) => [r.entry.id, failedChecks(r.checks).length === 0]));
  return COVERAGE_ITEMS.map((item) => {
    const ids = manifest.entries.filter((e) => item.matches(e, manifest)).map((e) => e.id);
    return { item, entryIds: ids.filter((id) => passed.get(id) === true), failedIds: ids.filter((id) => passed.get(id) === false) };
  });
}

/** The gaps a kind of entry always carries (plan 10 table), plus any the manifest adds. Sorted, unique. */
export function deviationsOf(entry: Entry): Deviation[] {
  const base: Deviation[] = [];
  if (entry.type === "link") {
    if (entry.kind === "d1_recording") base.push("G2");
    if (entry.kind === "deletion_commit") base.push("G4");
  } else if (entry.mode === "auto") {
    base.push("G1", "G2");
  } else if (entry.mode === "relayer") {
    base.push("G3");
  } else if (isGrantRecord(entry)) {
    base.push("G1", "G2");
  }
  return [...new Set([...base, ...(entry.deviations ?? [])])].sort();
}
