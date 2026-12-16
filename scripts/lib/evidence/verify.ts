/**
 * Verifies an evidence manifest (plan 10). Each transaction is read once (Horizon for Stellar, the
 * Base Sepolia RPC for mints, Iris for burns), checked, and its JSON kept in the store; links must
 * answer 200 and the retired hackathon hosts must not answer at all while Horizon does. --offline
 * reads only the store.
 */
import { baseTxUrl, stellarTxUrl } from "@pera/core/explorer";
import type { Hex, Transport } from "viem";
import { checkMint, createBaseReader, describeBaseTx, storedBaseMismatch, viemErrorText, type BaseReader } from "./base";
import { fail, pass, skipped, type CheckResult, type DomainResult, type EvidenceReport, type LinkResult, type TxResult, type TxSource } from "./checks";
import { checkLink, checkRetired, getJson, HttpError, type HttpOptions, type TcpConnect } from "./http";
import { attestedMessage, checkIris, irisUrlFor } from "./iris";
import { bridgeEntryOfMint, isBridgeEntry, type AutoEntry, type BridgeEntry, type EvidenceManifest, type RelayerEntry, type StellarEntry, type TxEntry } from "./schema";
import {
  checkGrantRecord,
  checkGrantWindow,
  checkRegistration,
  checkStellarTx,
  createHorizonReader,
  rulesFromBody,
  storedStellarMismatch,
  type HorizonHistory,
  type HorizonReader,
  type RulesSource,
} from "./stellar";
import { StoredBaseSchema, StoredStellarSchema, type StoredBaseTx, type StoredStellarTx, type TxStore } from "./store";

export interface VerifyOptions {
  /** Every HTTP request (Horizon, Iris, links, hackathon hosts, grant rules URLs) goes through it. */
  fetch: typeof fetch;
  /** The bare TCP connect to a hackathon host's ports 443 and 80 (tcpConnect in the CLI, a fake in tests). */
  connect: TcpConnect;
  /** viem transport for Base Sepolia (http(BASE_SEPOLIA_RPC_URL) in the CLI, a fake in tests). */
  baseTransport: Transport;
  store: TxStore;
  /** Read only the store: no request at all. */
  offline?: boolean;
  horizonUrl?: string;
  timeoutMs?: number;
  attempts?: number;
  retryDelayMs?: number;
}

/** Grant rules documents are small; anything larger is not one. */
const RULES_MAX_BYTES = 256 * 1024;

type Lookup<T> = { source: Exclude<TxSource, "missing">; tx: T; detail: string } | { source: "missing"; detail: string };
type BodyLookup = { ok: true; body: unknown | null } | { ok: false; detail: string };

const errorLabel = (e: unknown): string => (e instanceof HttpError ? e.label : e instanceof Error ? e.message.split("\n")[0]!.slice(0, 120) : "unknown error");

const sameUrl = (a: string, b: string): boolean => {
  try {
    return new URL(a).href === new URL(b).href;
  } catch {
    return false;
  }
};

class Run {
  private readonly http: HttpOptions;
  private readonly connect: TcpConnect;
  private readonly horizon: HorizonReader;
  private readonly base: BaseReader;
  private readonly offline: boolean;
  private readonly store: TxStore;
  private readonly stellarCache = new Map<string, Promise<Lookup<StoredStellarTx>>>();
  private readonly baseCache = new Map<string, Promise<Lookup<StoredBaseTx>>>();
  private readonly irisCache = new Map<string, Promise<BodyLookup>>();
  private readonly rulesCache = new Map<string, Promise<BodyLookup>>();
  /** Stored JSON to write at the end: the previous file merged with what this run read. */
  private readonly pending = new Map<string, object>();
  /** null once Horizon's root answered; otherwise why it did not. Asked only when a retired host is silent. */
  private networkProbe: Promise<string | null> | undefined;
  /** Horizon's history, read once and only when a stored transaction is gone from it. */
  private historyRead: Promise<HorizonHistory> | undefined;

  constructor(
    private readonly manifest: EvidenceManifest,
    opts: VerifyOptions,
  ) {
    // 15 s stays above undici's 10 s connect timeout (http.ts, checkRetired).
    this.http = { fetch: opts.fetch, timeoutMs: opts.timeoutMs ?? 15_000, attempts: opts.attempts ?? 2, retryDelayMs: opts.retryDelayMs ?? 1_000 };
    this.connect = opts.connect;
    this.horizon = createHorizonReader(this.http, opts.horizonUrl);
    this.base = createBaseReader(opts.baseTransport);
    this.offline = opts.offline ?? false;
    this.store = opts.store;
  }

  private readStored(hash: string): unknown {
    try {
      return this.pending.get(hash) ?? this.store.read(hash);
    } catch {
      return null;
    }
  }

  private update(hash: string, fields: object): void {
    const prev = this.readStored(hash);
    this.pending.set(hash, { ...(prev !== null && typeof prev === "object" ? prev : {}), ...fields });
  }

  flush(): void {
    for (const [hash, data] of this.pending) this.store.write(hash, data);
  }

  isStored(hash: string): boolean {
    return this.readStored(hash) !== null;
  }

  /** The stored JSON of a Stellar transaction, and why it cannot stand for that transaction (null: it can). */
  private storedStellar(hash: string): { tx: StoredStellarTx; problem: string | null } | null {
    const parsed = StoredStellarSchema.safeParse(this.readStored(hash));
    return parsed.success ? { tx: parsed.data, problem: storedStellarMismatch(hash, parsed.data) } : null;
  }

  private history(): Promise<HorizonHistory> {
    this.historyRead ??= this.horizon.history();
    return this.historyRead;
  }

  stellar(hash: string): Promise<Lookup<StoredStellarTx>> {
    let p = this.stellarCache.get(hash);
    if (!p) {
      p = this.lookupStellar(hash);
      this.stellarCache.set(hash, p);
    }
    return p;
  }

  private async lookupStellar(hash: string): Promise<Lookup<StoredStellarTx>> {
    const stored = this.storedStellar(hash);
    if (this.offline) {
      if (!stored) return { source: "missing", detail: "no stored JSON (offline run)" };
      if (stored.problem) return { source: "missing", detail: `the stored JSON is not this transaction's: ${stored.problem} (offline run)` };
      return { source: "stored", tx: stored.tx, detail: "stored JSON (offline run)" };
    }
    let found;
    try {
      found = await this.horizon.transaction(hash);
    } catch (e) {
      return { source: "missing", detail: `Horizon: ${errorLabel(e)}` };
    }
    if (found.status === "found") {
      const data = { network: "stellar:testnet", transaction: found.transaction, operations: found.operations, effects: found.effects };
      const parsed = StoredStellarSchema.safeParse(data);
      if (!parsed.success) return { source: "missing", detail: "Horizon: unexpected operation or effect records" };
      this.update(hash, data);
      return { source: "live", tx: parsed.data, detail: `on Horizon, ledger ${parsed.data.transaction.ledger}` };
    }
    // Gone from Horizon: a testnet reset if its latest ledger is below the one that held the transaction
    // and its history starts after the transaction. The stored record must be this transaction's own.
    if (!stored) return { source: "missing", detail: "not on Horizon (HTTP 404) and no stored JSON" };
    if (stored.problem) return { source: "missing", detail: `not on Horizon (HTTP 404), and the stored JSON is not this transaction's: ${stored.problem}` };
    let history: HorizonHistory;
    try {
      history = await this.history();
    } catch (e) {
      return { source: "missing", detail: `not on Horizon (HTTP 404); its history is unreadable: ${errorLabel(e)}` };
    }
    const { ledger, created_at: createdAt } = stored.tx.transaction;
    if (history.latest >= ledger) {
      return { source: "missing", detail: `not on Horizon (HTTP 404) although its latest ledger ${history.latest} is past the stored ledger ${ledger}` };
    }
    // Without this, any stored file that names a ledger above Horizon's latest would pass as archived.
    if (!(Date.parse(history.elderClosedAt) > Date.parse(createdAt))) {
      return {
        source: "missing",
        detail: `not on Horizon (HTTP 404), yet no sign of a reset: Horizon's oldest ledger ${history.elder} closed ${history.elderClosedAt}, not after the stored transaction (${createdAt})`,
      };
    }
    return {
      source: "archived",
      tx: stored.tx,
      detail: `archived (pre-reset): Horizon's latest ledger ${history.latest} is below the stored ledger ${ledger}, and its oldest ledger ${history.elder} closed ${history.elderClosedAt}, after the transaction`,
    };
  }

  baseTx(hash: string): Promise<Lookup<StoredBaseTx>> {
    let p = this.baseCache.get(hash);
    if (!p) {
      p = this.lookupBase(hash);
      this.baseCache.set(hash, p);
    }
    return p;
  }

  private async lookupBase(hash: string): Promise<Lookup<StoredBaseTx>> {
    if (this.offline) {
      const parsed = StoredBaseSchema.safeParse(this.readStored(hash));
      if (!parsed.success) return { source: "missing", detail: "no stored JSON (offline run)" };
      const problem = storedBaseMismatch(hash, parsed.data);
      if (problem) return { source: "missing", detail: `the stored JSON is not this transaction's: ${problem} (offline run)` };
      return { source: "stored", tx: parsed.data, detail: "stored JSON (offline run)" };
    }
    const chainProblem = await this.base.chainProblem();
    if (chainProblem) return { source: "missing", detail: chainProblem };
    let data: StoredBaseTx | null;
    try {
      data = await this.base.lookup(hash as Hex);
    } catch (e) {
      return { source: "missing", detail: `Base Sepolia RPC: ${viemErrorText(e)}` };
    }
    if (!data) return { source: "missing", detail: "no receipt on Base Sepolia" };
    const parsed = StoredBaseSchema.safeParse(data);
    if (!parsed.success) return { source: "missing", detail: "Base Sepolia RPC: unexpected transaction or receipt" };
    // The RPC URL is the operator's choice; an answer for another transaction must not be stored under this hash.
    const problem = storedBaseMismatch(hash, parsed.data);
    if (problem) return { source: "missing", detail: `Base Sepolia RPC: the answer is not this transaction's: ${problem}` };
    this.update(hash, data);
    return { source: "live", tx: parsed.data, detail: `on Base Sepolia, ${describeBaseTx(parsed.data)}` };
  }

  /** Iris's answer for a burn (null body: Iris answered 404). Stored with the burn when the burn was read live. */
  iris(entry: BridgeEntry): Promise<BodyLookup> {
    let p = this.irisCache.get(entry.hash);
    if (!p) {
      p = this.lookupIris(entry);
      this.irisCache.set(entry.hash, p);
    }
    return p;
  }

  private async lookupIris(entry: BridgeEntry): Promise<BodyLookup> {
    const url = irisUrlFor(entry.hash);
    const burn = await this.stellar(entry.hash);
    const stored = burn.source !== "missing" && burn.tx.iris?.url === url ? burn.tx.iris.body : undefined;
    if (this.offline) return stored === undefined ? { ok: false, detail: "no stored Iris response (offline run)" } : { ok: true, body: stored };
    let got;
    try {
      got = await getJson(url, this.http);
    } catch (e) {
      return { ok: false, detail: `Iris: ${errorLabel(e)}` };
    }
    // After a testnet reset Iris may forget the burn too; the stored answer is then the evidence.
    if (got.status === "not_found") return burn.source === "archived" && stored !== undefined ? { ok: true, body: stored } : { ok: true, body: null };
    if (burn.source === "live") this.update(entry.hash, { iris: { url, body: got.body } });
    return { ok: true, body: got.body };
  }

  /** A grant rules document from its URL; stored with the grant transaction when that was read live. */
  rulesFromUrl(url: string, grantHash: string): Promise<BodyLookup> {
    const key = `${grantHash} ${url}`;
    let p = this.rulesCache.get(key);
    if (!p) {
      p = this.lookupRules(url, grantHash);
      this.rulesCache.set(key, p);
    }
    return p;
  }

  private async lookupRules(url: string, grantHash: string): Promise<BodyLookup> {
    const grant = await this.stellar(grantHash);
    const copy = grant.source !== "missing" ? grant.tx.grant_rules?.find((r) => r.url === url) : undefined;
    if (this.offline || grant.source === "archived") {
      return copy === undefined ? { ok: false, detail: `no stored copy of the rules (${this.offline ? "offline run" : "archived grant"})` } : { ok: true, body: copy.body };
    }
    let got;
    try {
      got = await getJson(url, this.http, { maxBytes: RULES_MAX_BYTES });
    } catch (e) {
      return { ok: false, detail: errorLabel(e) };
    }
    if (got.status === "not_found") return { ok: false, detail: "HTTP 404" };
    if (grant.source === "live") this.keepRules(grantHash, url, got.body);
    return { ok: true, body: got.body };
  }

  /** One copy per URL: auto entries of the same grant may publish its rules at different URLs. */
  private keepRules(grantHash: string, url: string, body: unknown): void {
    const prev = StoredStellarSchema.shape.grant_rules.safeParse((this.readStored(grantHash) as { grant_rules?: unknown } | null)?.grant_rules);
    const others = (prev.success ? (prev.data ?? []) : []).filter((r) => r.url !== url);
    // Sorted, so the file does not change with the order of the manifest's entries.
    const grantRules = [...others, { url, body }].sort((a, b) => (a.url < b.url ? -1 : a.url > b.url ? 1 : 0));
    this.update(grantHash, { grant_rules: grantRules });
  }

  // ---------------------------------------------------------------------------

  async verifyTx(entry: TxEntry): Promise<TxResult> {
    return entry.mode === "relayer" ? this.verifyMint(entry) : this.verifyStellar(entry);
  }

  private existsCheck(look: Lookup<unknown>): CheckResult {
    if (look.source === "missing") return fail("exists", look.detail);
    if (look.source === "stored") return skipped("exists", "not read again (offline run); checks below use the stored JSON");
    return pass("exists", look.detail);
  }

  /** docs/evidence.md links the transaction through this URL, so it must be the testnet page of exactly this hash. */
  private explorerCheck(entry: TxEntry): CheckResult {
    const want = entry.mode === "relayer" ? baseTxUrl(entry.hash) : stellarTxUrl(entry.hash);
    return sameUrl(entry.explorer, want)
      ? pass("explorer", `the ${entry.mode === "relayer" ? "Base Sepolia" : "Stellar testnet"} explorer page of this transaction`)
      : fail("explorer", `the explorer link is not ${want}`);
  }

  private async verifyStellar(entry: StellarEntry): Promise<TxResult> {
    const checks: CheckResult[] = [this.explorerCheck(entry)];
    const look = await this.stellar(entry.hash);
    checks.push(this.existsCheck(look));
    if (look.source !== "missing") checks.push(...checkStellarTx(entry, look.tx));
    if (entry.mode === "auto") checks.push(...(await this.grantChecks(entry, look)));
    if (isBridgeEntry(entry)) {
      const iris = await this.iris(entry);
      checks.push(iris.ok ? checkIris(entry, iris.body) : fail("iris", iris.detail));
      checks.push(checkRegistration(entry));
    }
    return { kind: "tx", entry, source: look.source, checks, stored: false };
  }

  private async grantChecks(entry: AutoEntry, look: Lookup<StoredStellarTx>): Promise<CheckResult[]> {
    const grant = await this.stellar(entry.grant_tx);
    if (grant.source === "missing") return [fail("grant_record", `grant transaction ${entry.grant_tx}: ${grant.detail}`)];
    const sources: RulesSource[] = [];
    if (entry.grant_rules !== undefined) sources.push({ label: "the manifest's grant_rules", rules: { ok: true, value: entry.grant_rules } });
    if (entry.grant_rules_url !== undefined) {
      const got = await this.rulesFromUrl(entry.grant_rules_url, entry.grant_tx);
      sources.push({ label: "grant_rules_url", rules: got.ok ? { ok: true, value: rulesFromBody(got.body) } : { ok: false, problem: got.detail } });
    }
    const out = [checkGrantRecord(entry, grant.tx, sources)];
    if (look.source !== "missing") out.push(checkGrantWindow(entry, look.tx, grant.tx));
    return out;
  }

  private async verifyMint(entry: RelayerEntry): Promise<TxResult> {
    const checks: CheckResult[] = [this.explorerCheck(entry)];
    const look = await this.baseTx(entry.hash);
    checks.push(this.existsCheck(look));
    if (look.source !== "missing") {
      // The manifest schema pairs every mint with exactly one bridge entry.
      const bridge = bridgeEntryOfMint(this.manifest.entries, entry);
      const iris = bridge ? await this.iris(bridge) : null;
      const message = iris?.ok && iris.body !== null ? attestedMessage(iris.body) : null;
      checks.push(...checkMint(entry, look.tx, { evmAddress: bridge?.bridge.evm_address ?? "", irisMessage: message }));
    }
    return { kind: "tx", entry, source: look.source, checks, stored: false };
  }

  async verifyLink(url: string): Promise<CheckResult> {
    return this.offline ? skipped("link", "not checked (offline run)") : checkLink(url, this.http);
  }

  async verifyRetired(host: string): Promise<CheckResult> {
    if (this.offline) return skipped("retired", "not checked (offline run)");
    const result = await checkRetired(host, { ...this.http, connect: this.connect });
    if (result.status !== "pass") return result;
    // Without a network every host looks gone: silence counts only while Horizon answers.
    this.networkProbe ??= this.horizon.latestLedger().then(
      () => null,
      (e: unknown) => errorLabel(e),
    );
    const problem = await this.networkProbe;
    return problem === null ? pass("retired", `${result.detail}; Horizon testnet answered`) : fail("retired", `cannot tell: Horizon testnet did not answer either (${problem})`);
  }
}

/** Runs every check of the manifest. Network and store access come from `opts`; nothing else is touched. */
export async function verifyEvidence(manifest: EvidenceManifest, opts: VerifyOptions): Promise<EvidenceReport> {
  const run = new Run(manifest, opts);
  const results: (TxResult | LinkResult)[] = [];
  for (const entry of manifest.entries) {
    if (entry.type === "link") results.push({ kind: "link", entry, checks: [await run.verifyLink(entry.url)] });
    else results.push(await run.verifyTx(entry));
  }
  const domains: DomainResult[] = [];
  for (const domain of manifest.retired_domains) domains.push({ domain, checks: [await run.verifyRetired(domain.host)] });
  run.flush();
  for (const r of results) if (r.kind === "tx") r.stored = run.isStored(r.entry.hash);
  return { offline: opts.offline ?? false, results, domains };
}
