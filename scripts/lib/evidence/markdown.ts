/**
 * docs/evidence.md from a verification report. The output depends only on the manifest, the check
 * results and the verification date, so two runs over the same chain state differ in the date alone.
 * Every manifest string goes through text.ts.
 */
import { baseTxUrl, stellarTxUrl } from "@pera/core/explorer";
import { failedChecks, reportCounts, shortHash, type CheckResult, type EvidenceReport, type LinkResult, type TxResult } from "./checks";
import { coverage, DEVIATION_TEXT, deviationsOf } from "./coverage";
import { DEVIATIONS, isBridgeEntry, type Deviation, type EvidenceManifest, type TxEntry } from "./schema";
import { mdCode, mdLink, mdRelLink, mdText, mdUrl } from "./text";

export interface RenderOptions {
  /** Verification date, YYYY-MM-DD (from --date or the run). */
  date: string;
  /** Relative link from the markdown file to a stored transaction file. */
  txHref: (hash: string) => string;
}

const NETWORK_TEXT = { "stellar:testnet": "Stellar testnet", "base-sepolia": "Base Sepolia" } as const;
const DASH = "–";

const anchor = (id: string): string => `[${mdText(id)}](#${id})`;
const gaps = (ds: readonly Deviation[]): string => (ds.length ? ds.join(", ") : DASH);
const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? "" : "s"}`;

function txLink(entry: TxEntry): string {
  const href = mdUrl(entry.explorer);
  return href ? `[${mdCode(shortHash(entry.hash))}](${href})` : mdCode(shortHash(entry.hash));
}

function rowResult(r: TxResult | LinkResult): string {
  const failed = failedChecks(r.checks);
  if (r.kind === "link") {
    const c = r.checks[0];
    return c ? `${c.status}: ${mdText(c.detail, 120)}` : DASH;
  }
  if (failed.length) return `fail: ${failed.map((c) => c.name).join(", ")}`;
  if (r.source === "archived") return "archived (pre-reset)";
  if (r.source === "stored") return "pass (offline, stored JSON)";
  return "pass";
}

const checkLine = (c: CheckResult): string => `- ${c.name}: ${c.status}. ${mdText(c.detail, 400)}`;

const joinList = (xs: readonly string[]): string => (xs.length < 2 ? xs.join("") : `${xs.slice(0, -1).join(", ")} and ${xs.at(-1)}`);

/** What a live run read for this manifest, so the header names no source it did not use. */
function sources(manifest: EvidenceManifest): string {
  const txs = manifest.entries.filter((e) => e.type === "tx");
  const read = [
    ...(txs.some((e) => e.network === "stellar:testnet") ? ["Horizon testnet"] : []),
    ...(txs.some((e) => e.network === "base-sepolia") ? ["the Base Sepolia RPC"] : []),
    ...(manifest.entries.some(isBridgeEntry) ? ["Circle's Iris sandbox"] : []),
    ...(manifest.entries.some((e) => e.type === "link") ? ["the links"] : []),
    ...(manifest.retired_domains.length ? ["the hackathon hosts"] : []),
  ];
  return read.length ? `against ${joinList(read)}` : "with nothing to check";
}

function entryDetails(r: TxResult, manifest: EvidenceManifest, opts: RenderOptions): string[] {
  const e = r.entry;
  // The title follows a label: untrusted text never starts a line, where it could open a block.
  const out = [`### ${e.id}`, "", `- Title: ${mdText(e.title)}`];
  const facts = [`Mode ${e.mode}`];
  if (e.mode !== "owner" && e.mode !== "spike") facts.push(`tool ${e.tool}`);
  facts.push(NETWORK_TEXT[e.network]);
  if (e.mode !== "relayer") facts.push(`owner ${mdCode(e.owner)}`);
  if (e.operation_id !== undefined) facts.push(`operation ${mdCode(e.operation_id)}`);
  out.push(`- ${facts.join(", ")}.`);
  if (e.mode === "ask") {
    const client = `${e.mcp_client.name}${e.mcp_client.version ? ` ${e.mcp_client.version}` : ""}`;
    out.push(`- Approval ${mdCode(e.approval_id)}, MCP client ${mdText(client, 160)}.`);
    out.push(`- Reason, as the assistant wrote it: ${mdText(e.reason)}`);
  }
  if (e.mode === "auto") {
    const rules = [
      ...(e.grant_rules !== undefined ? ["inline in the manifest"] : []),
      ...(e.grant_rules_url !== undefined ? [mdLink("published", e.grant_rules_url)] : []),
    ].join(" and ");
    out.push(`- Grant transaction ${mdLink(shortHash(e.grant_tx), stellarTxUrl(e.grant_tx))}, rules hash ${mdCode(e.rules_hash)}, expires ${mdCode(e.expires_at)}; rules ${rules}.`);
  }
  if ((e.mode === "ask" || e.mode === "auto") && e.route !== undefined) out.push(`- Route: ${e.route}.`);
  if (isBridgeEntry(e)) {
    const b = e.bridge;
    out.push(`- Burn: this transaction. Iris: ${mdLink("attestation", b.iris)}. Mint: ${mdLink(shortHash(b.mint), baseTxUrl(b.mint))}. Registered EVM address ${mdCode(b.evm_address)}.`);
    out.push(`- Registration message, signed by the owner with SEP-53: ${mdText(b.registration.message, 600)}`);
    out.push(`- Registration signature: ${mdCode(b.registration.signature)}`);
  }
  if (e.mode === "owner" && e.rules_hash !== undefined) out.push(`- Grant record value: ${mdCode(e.rules_hash)}.`);
  if (e.mode === "relayer") {
    const burn = manifest.entries.find((x) => isBridgeEntry(x) && x.bridge.mint === e.hash);
    if (burn) out.push(`- Mint for the burn in ${anchor(burn.id)}.`);
  }
  if (e.note !== undefined) out.push(`- Note: ${mdText(e.note, 500)}`);
  if (r.stored) out.push(`- Stored JSON: ${mdRelLink(`evidence/tx/${e.hash}.json`, opts.txHref(e.hash))}`);
  out.push("", ...r.checks.map(checkLine), "");
  return out;
}

export function renderEvidenceMarkdown(manifest: EvidenceManifest, report: EvidenceReport, opts: RenderOptions): string {
  // Transactions have a section of their own to link to; a link entry points at its URL.
  const byId = new Map(manifest.entries.map((e) => [e.id, e]));
  const proof = (id: string): string => {
    const e = byId.get(id);
    return e?.type === "link" ? mdLink(e.id, e.url) : anchor(id);
  };
  const counts = reportCounts(report);
  const txs = report.results.filter((r): r is TxResult => r.kind === "tx");
  const links = report.results.filter((r): r is LinkResult => r.kind === "link");
  const result =
    counts.failed > 0
      ? `Result: ${counts.failed} of ${plural(counts.checks, "check")} failed.`
      : `Result: no check failed (${plural(counts.checks, "check")}${counts.skipped ? `, ${counts.skipped} not run offline` : ""}).`;
  const source = report.offline
    ? "from the JSON stored in evidence/tx only (--offline): the chain, Iris, the links and the hackathon hosts were not read again"
    : sources(manifest);

  const out: string[] = [
    "# Evidence",
    "",
    "<!-- Generated by `pnpm evidence:verify` from evidence/evidence.json. Edit the manifest and run the verifier instead of editing this file. -->",
    "",
    `Verified on ${opts.date} ${source}. ${result}`,
    "",
    "The two modes look the same on chain, and Privy signers are not on chain: the links, the D1 recording and the video show the mode. In ask mode the owner signs in the browser with their Privy wallet; in auto mode Privy signs with the same wallet key when pera's authorization key, the additional signer the owner added, asks it to. Either way the chain shows a signature by the owner's Stellar key. In the manifest an ask entry carries its approval id and an auto entry its grant transaction.",
    "",
    "Each transaction links to its explorer page and to the JSON Horizon (or the Base Sepolia RPC) served for it, stored in evidence/tx when it was verified; a stored file counts only when its own hash, and for Stellar its envelope, is the transaction's. If Horizon no longer has a transaction, its latest ledger is below the stored one and its oldest ledger closed after the transaction, the testnet was reset: the entry shows archived (pre-reset) and its checks run on the stored JSON.",
    "",
    "## Coverage",
    "",
    "The items of plan 10 and the entries that prove them; an entry with a failed check is listed as failed, not as proof. The deviations are explained at the end.",
    "",
    "| Item | SOW | Deviations | Entries |",
    "|---|---|---|---|",
    ...coverage(manifest, report).map(({ item, entryIds, failedIds }) => {
      const cell = [entryIds.map(proof).join(", "), failedIds.length ? `failed: ${failedIds.map(proof).join(", ")}` : ""].filter(Boolean).join("; ");
      return `| ${mdText(item.label)} | ${mdText(item.sow)} | ${gaps(item.deviations)} | ${cell || "missing"} |`;
    }),
    "",
    "## Transactions",
    "",
  ];

  if (txs.length === 0) out.push("No transactions yet.", "");
  else {
    out.push("| Entry | Mode | Tool | Network | SOW | Deviations | Transaction | JSON | Date | Result |", "|---|---|---|---|---|---|---|---|---|---|");
    for (const r of txs) {
      const e = r.entry;
      const tool = e.mode === "owner" || e.mode === "spike" ? DASH : e.tool;
      const json = r.stored ? mdRelLink("json", opts.txHref(e.hash)) : DASH;
      out.push(`| ${anchor(e.id)} | ${e.mode} | ${tool} | ${NETWORK_TEXT[e.network]} | ${mdText(e.sow)} | ${gaps(deviationsOf(e))} | ${txLink(e)} | ${json} | ${e.date} | ${rowResult(r)} |`);
    }
    out.push("");
  }

  out.push("## Links", "");
  if (links.length === 0) out.push("No links yet.", "");
  else {
    out.push("| Entry | Kind | SOW | Deviations | Link | Result |", "|---|---|---|---|---|---|");
    for (const r of links) {
      const e = r.entry;
      out.push(`| ${mdText(e.id)} | ${e.kind} | ${mdText(e.sow)} | ${gaps(deviationsOf(e))} | ${mdLink(e.title, e.url)} | ${rowResult(r)} |`);
    }
    out.push("");
    for (const r of links) if (r.entry.note !== undefined) out.push(`- ${mdText(r.entry.id)}: ${mdText(r.entry.note, 500)}`);
    if (links.some((r) => r.entry.note !== undefined)) out.push("");
  }

  out.push(
    "## Hackathon hosts",
    "",
    "The hackathon deploy is deleted, not stopped (G4). A host passes only when neither https nor plain http gets an answer and nothing takes a TCP connection on port 443 or 80 (no DNS record, a refused connection or a connect timeout), while Horizon testnet answers. Any HTTP answer (a 404 or a redirect included), TLS error or accepted connection means something still serves the name; a request that times out after connecting and other network errors prove nothing and fail.",
    "",
  );
  if (report.domains.length === 0) out.push("No hosts listed.", "");
  else {
    out.push("| Host | SOW | Result |", "|---|---|---|");
    for (const d of report.domains) {
      const c = d.checks[0];
      out.push(`| ${mdCode(d.domain.host)} | ${mdText(d.domain.sow)} | ${c ? `${c.status}: ${mdText(c.detail, 120)}` : DASH} |`);
    }
    out.push("");
    const notes = report.domains.filter((d) => d.domain.note !== undefined);
    for (const d of notes) out.push(`- ${mdCode(d.domain.host)}: ${mdText(d.domain.note!, 500)}`);
    if (notes.length) out.push("");
  }

  out.push("## Checks", "");
  if (txs.length === 0) out.push("No transactions to check yet.", "");
  for (const r of txs) out.push(...entryDetails(r, manifest, opts));

  out.push("## Deviations from the SOW", "", ...DEVIATIONS.map((g) => `- ${g}: ${mdText(DEVIATION_TEXT[g], 600)}`), "");
  out.push("The video and the D1 recording are unlisted YouTube videos or GitHub Release attachments.", "");
  return out.join("\n");
}
