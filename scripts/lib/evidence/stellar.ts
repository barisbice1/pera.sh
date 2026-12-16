/**
 * Stellar evidence from Horizon only (plan 10): the transaction, its operations and its effects as
 * Horizon serves them, read live or from evidence/tx. Horizon has no contract events beyond Stellar
 * Asset Contract balance changes, so a SEP-41 swap output is read from the call's own recipient
 * argument and a CCTP burn's recipient from its mint_recipient argument.
 */
import { bytes32ToEvmAddress } from "@pera/cctp";
import { CCTP, HORIZON_URL, NETWORK_PASSPHRASE, USDC } from "@pera/core/constants";
import { isPeraMessage, verifyGrantRules, type GrantRules } from "@pera/policy";
import { GRANT_DATA_NAME, parseGrantRecordValue, verifySep53 } from "@pera/stellar/pure";
import { SOROSWAP_SWAP_ENTRYPOINTS } from "@pera/swap";
import { Address, FeeBumpTransaction, TransactionBuilder, xdr, type Transaction } from "@stellar/stellar-sdk";
import { z } from "zod";
import { check, fail, pass, shortHash, type CheckResult } from "./checks";
import { getJson, HttpError, type HttpOptions } from "./http";
import type { AutoEntry, BridgeEntry, Expect, OwnerEntry, StellarEntry } from "./schema";
import { HorizonTxSchema, type HorizonOp, type StoredStellarTx } from "./store";

// ---------------------------------------------------------------------------
// Reading Horizon
// ---------------------------------------------------------------------------

export type HorizonLookup =
  | { status: "found"; transaction: object; operations: object[]; effects: object[] }
  | { status: "not_found" };

/** The ledgers Horizon's history holds: the latest, the oldest, and when the oldest one closed. */
export interface HorizonHistory {
  latest: number;
  elder: number;
  elderClosedAt: string;
}

export interface HorizonReader {
  transaction(hash: string): Promise<HorizonLookup>;
  /** history_latest_ledger from Horizon's root resource. */
  latestLedger(): Promise<number>;
  /** history_latest_ledger and history_elder_ledger from the root resource, and the elder ledger's closed_at. */
  history(): Promise<HorizonHistory>;
}

const PAGE_LIMIT = 200;
const MAX_PAGES = 5;
const PageSchema = z.looseObject({
  _embedded: z.looseObject({ records: z.array(z.unknown()) }),
  _links: z.looseObject({ next: z.looseObject({ href: z.string() }).optional() }).optional(),
});
const RootSchema = z.looseObject({ history_latest_ledger: z.number().int().nonnegative() });
const HistoryRootSchema = RootSchema.extend({ history_elder_ledger: z.number().int().nonnegative() });
const LedgerSchema = z.looseObject({
  sequence: z.number().int().nonnegative(),
  closed_at: z.string().refine((s) => !Number.isNaN(Date.parse(s))),
});

const isPlainObject = (v: unknown): v is object => typeof v === "object" && v !== null && !Array.isArray(v);

function sameOrigin(href: string, origin: string): boolean {
  try {
    return new URL(href).origin === origin;
  } catch {
    return false;
  }
}

/** Horizon testnet unless `baseUrl` says otherwise (tests). Records are kept exactly as served. */
export function createHorizonReader(http: HttpOptions, baseUrl: string = HORIZON_URL): HorizonReader {
  const base = baseUrl.replace(/\/+$/, "");
  const origin = new URL(base).origin;

  async function records(first: string): Promise<object[]> {
    const out: object[] = [];
    let url: string | null = first;
    for (let page = 0; url !== null; page++) {
      if (page >= MAX_PAGES) throw new HttpError(`more than ${MAX_PAGES * PAGE_LIMIT} records`, 200);
      const got = await getJson(url, http);
      if (got.status === "not_found") throw new HttpError("HTTP 404", 404);
      const parsed = PageSchema.safeParse(got.body);
      if (!parsed.success || !parsed.data._embedded.records.every(isPlainObject)) throw new HttpError("unexpected Horizon response", 200);
      const recs = parsed.data._embedded.records as object[];
      out.push(...recs);
      const next = parsed.data._links?.next?.href;
      // Horizon always links a next page; a short page is the last one.
      url = recs.length === PAGE_LIMIT && next !== undefined && sameOrigin(next, origin) ? next : null;
    }
    return out;
  }

  return {
    async transaction(hash) {
      const got = await getJson(`${base}/transactions/${hash}`, http);
      if (got.status === "not_found") return { status: "not_found" };
      const tx = HorizonTxSchema.safeParse(got.body);
      const inner = (got.body as { inner_transaction?: { hash?: unknown } } | null)?.inner_transaction?.hash;
      if (!tx.success || (tx.data.hash !== hash && inner !== hash)) throw new HttpError("unexpected Horizon response", 200);
      const operations = await records(`${base}/transactions/${hash}/operations?limit=${PAGE_LIMIT}`);
      const effects = await records(`${base}/transactions/${hash}/effects?limit=${PAGE_LIMIT}`);
      return { status: "found", transaction: got.body as object, operations, effects };
    },
    async latestLedger() {
      const got = await getJson(`${base}/`, http);
      const parsed = got.status === "ok" ? RootSchema.safeParse(got.body) : null;
      if (!parsed?.success) throw new HttpError("unexpected Horizon root response", 200);
      return parsed.data.history_latest_ledger;
    },
    async history() {
      const got = await getJson(`${base}/`, http);
      const root = got.status === "ok" ? HistoryRootSchema.safeParse(got.body) : null;
      if (!root?.success) throw new HttpError("unexpected Horizon root response", 200);
      const elder = root.data.history_elder_ledger;
      const record = await getJson(`${base}/ledgers/${elder}`, http);
      const ledger = record.status === "ok" ? LedgerSchema.safeParse(record.body) : null;
      if (!ledger?.success || ledger.data.sequence !== elder) throw new HttpError("unexpected Horizon ledger response", 200);
      return { latest: root.data.history_latest_ledger, elder, elderClosedAt: ledger.data.closed_at };
    },
  };
}

/**
 * Why a stored Horizon record cannot stand for transaction `hash` (null: it can). Its hash, or for a
 * fee bump its inner transaction's, must be `hash`, and its envelope_xdr, decoded on testnet, must be
 * that transaction or a fee bump around it: a file written by hand or saved under another name fails
 * here. The live path needs none of this, Horizon answers for `hash` itself.
 */
export function storedStellarMismatch(hash: string, tx: StoredStellarTx): string | null {
  const t = tx.transaction;
  const inner = t.inner_transaction?.hash;
  if (t.hash !== hash && inner !== hash) return `it is the record of transaction ${shortHash(t.hash)}`;
  if (t.envelope_xdr === undefined) return "it has no envelope_xdr to recompute the hash from";
  let envelope: Transaction | FeeBumpTransaction;
  try {
    envelope = TransactionBuilder.fromXDR(t.envelope_xdr, NETWORK_PASSPHRASE);
  } catch {
    return "its envelope_xdr does not decode";
  }
  // hash() is a Uint8Array in stellar-sdk 17: its own toString does not take "hex".
  const outer = Buffer.from(envelope.hash()).toString("hex");
  const wrapped = envelope instanceof FeeBumpTransaction ? Buffer.from(envelope.innerTransaction.hash()).toString("hex") : null;
  // Horizon serves a fee bump under either hash, with the one asked for in `hash` and the fee bump's envelope.
  if (t.hash !== outer && t.hash !== wrapped) return `its envelope_xdr hashes to ${shortHash(outer)} on testnet, not ${shortHash(t.hash)}`;
  if (inner !== undefined && wrapped !== inner) return `its envelope_xdr wraps ${wrapped === null ? "no transaction" : shortHash(wrapped)}, not ${shortHash(inner)}`;
  return null;
}

// ---------------------------------------------------------------------------
// Decoding what Horizon reports
// ---------------------------------------------------------------------------

export interface DecodedCall {
  contract: string;
  fn: string;
  args: xdr.ScVal[];
}

/**
 * The contract call of an invoke_host_function operation. Horizon lists the contract address, the
 * function symbol and then the arguments in `parameters`, each a base64 ScVal.
 */
export function decodeInvoke(op: HorizonOp): DecodedCall | null {
  if (op.type !== "invoke_host_function" || !op.parameters || op.parameters.length < 2) return null;
  try {
    // A parameter Horizon could not serialize reads "n/a" and fails here: the call is then undecodable.
    const vals = op.parameters.map((p) => xdr.ScVal.fromXdr(p.value, "base64"));
    const target = vals[0]!;
    const fnVal = vals[1]!;
    if (target.type !== "scvAddress" || fnVal.type !== "scvSymbol") return null;
    return { contract: Address.fromScVal(target).toString(), fn: fnVal.sym.toStringStrict(), args: vals.slice(2) };
  } catch {
    return null;
  }
}

const addressArg = (v: xdr.ScVal | undefined): string | null => {
  if (v?.type !== "scvAddress") return null;
  try {
    return Address.fromScVal(v).toString();
  } catch {
    return null;
  }
};

/** The `to`/`user` of a Soroswap router or aggregator swap: the only account that receives its output. */
export function soroswapRecipient(call: DecodedCall): string | null {
  const ep = SOROSWAP_SWAP_ENTRYPOINTS.find((e) => e.fn === call.fn && e.argCount === call.args.length);
  return ep ? addressArg(call.args[ep.recipient.index]) : null;
}

export interface BurnArgs {
  destinationDomain: number | null;
  /** Lower-case EVM address, or null when mint_recipient is not one. */
  mintRecipient: string | null;
}

/** deposit_for_burn(from, amount, destination_domain, mint_recipient, burn_token, destination_caller, max_fee, min_finality_threshold) on the TokenMessengerMinter. */
export function burnArgs(call: DecodedCall): BurnArgs | null {
  if (call.contract !== CCTP.tokenMessengerMinter || call.fn !== "deposit_for_burn" || call.args.length !== 8) return null;
  const domain = call.args[2]!;
  const recipient = call.args[3]!;
  let mintRecipient: string | null = null;
  if (recipient.type === "scvBytes" && recipient.bytes.value.length === 32) {
    mintRecipient = bytes32ToEvmAddress(Uint8Array.from(recipient.bytes.value));
  }
  return { destinationDomain: domain.type === "scvU32" ? domain.u32 : null, mintRecipient };
}

const calls = (tx: StoredStellarTx): DecodedCall[] => tx.operations.flatMap((op) => decodeInvoke(op) ?? []);

/** Every address this transaction credited, as far as Horizon shows it. */
export function creditedParties(tx: StoredStellarTx): string[] {
  const out = new Set<string>();
  for (const op of tx.operations) {
    if (op.type === "payment" || op.type === "path_payment_strict_send" || op.type === "path_payment_strict_receive") {
      if (op.to) out.add(op.to);
    } else if (op.type === "create_account") {
      if (op.account) out.add(op.account);
    } else if (op.type === "account_merge") {
      if (op.into) out.add(op.into);
    } else if (op.type === "invoke_host_function") {
      for (const c of op.asset_balance_changes ?? []) if ((c.type === "transfer" || c.type === "mint") && c.to) out.add(c.to);
      const call = decodeInvoke(op);
      if (call) {
        const swapTo = soroswapRecipient(call);
        if (swapTo) out.add(swapTo);
        const burn = burnArgs(call);
        if (burn?.mintRecipient) out.add(burn.mintRecipient);
      }
    }
  }
  for (const e of tx.effects) {
    if (e.type === "account_credited" && e.account) out.add(e.account);
    if (e.type === "contract_credited" && e.contract) out.add(e.contract);
  }
  return [...out];
}

/** The 32-byte value the transaction's manage_data("pera.grant") writes, as hex; null if none. */
export function grantRecordValue(tx: StoredStellarTx): string | null {
  const op = tx.operations.find((o) => o.type === "manage_data" && o.name === GRANT_DATA_NAME);
  return op ? parseGrantRecordValue(op.value ?? null) : null;
}

const list = (xs: readonly string[]): string => (xs.length ? xs.join(", ") : "none");
const sameAddress = (a: string, b: string): boolean => (a.startsWith("0x") || b.startsWith("0x") ? a.toLowerCase() === b.toLowerCase() : a === b);

// ---------------------------------------------------------------------------
// Checks
// ---------------------------------------------------------------------------

/** UTC date of the ledger that holds the transaction. */
export const stellarTxDate = (tx: StoredStellarTx): string => tx.transaction.created_at.slice(0, 10);

function checkOwner(entry: StellarEntry, tx: StoredStellarTx): CheckResult {
  if ((entry.mode === "ask" || entry.mode === "auto") && entry.tool === "pay") {
    // x402: the facilitator submits and pays the fee; the owner signs only the USDC transfer.
    const paid =
      tx.operations.some((op) => (op.asset_balance_changes ?? []).some((c) => c.from === entry.owner)) ||
      tx.effects.some((e) => e.type === "account_debited" && e.account === entry.owner);
    return check("owner", paid, "the payment left the owner's wallet", `nothing left the owner's wallet ${entry.owner}`);
  }
  const source = tx.transaction.source_account;
  return check("owner", source === entry.owner, "the owner's wallet is the source account", `the source account is ${source}, not the owner ${entry.owner}`);
}

function checkOperation(expect: Expect, tx: StoredStellarTx): CheckResult {
  const types = [...new Set(tx.operations.map((o) => o.type))];
  return check("operation", types.includes(expect.op), expect.op, `no ${expect.op} operation (operations: ${list(types)})`);
}

function checkContract(expect: Expect, tx: StoredStellarTx): CheckResult {
  const found = calls(tx);
  const hit = found.find((c) => (!expect.contract || c.contract === expect.contract) && (!expect.function || c.fn === expect.function));
  const want = `${expect.function ?? "a function"} on ${expect.contract ?? "a contract"}`;
  return hit
    ? pass("contract", `${hit.fn} on ${hit.contract}`)
    : fail("contract", `no call to ${want} (calls: ${list(found.map((c) => `${c.fn} on ${c.contract}`))})`);
}

function checkRecipient(recipient: string, tx: StoredStellarTx): CheckResult {
  const parties = creditedParties(tx);
  return check("recipient", parties.some((p) => sameAddress(p, recipient)), `credited ${recipient}`, `${recipient} was not credited (credited: ${list(parties)})`);
}

/** A Soroswap swap is pinned to expect.contract (the schema requires it): an entrypoint's name and arity alone fit any contract. */
function checkRoute(route: "soroswap" | "classic", expect: Expect, tx: StoredStellarTx): CheckResult {
  if (route === "soroswap") {
    const swap = calls(tx).find((c) => c.contract === expect.contract && SOROSWAP_SWAP_ENTRYPOINTS.some((e) => e.fn === c.fn && e.argCount === c.args.length));
    return swap ? pass("route", `Soroswap ${swap.fn} on ${swap.contract}`) : fail("route", `no Soroswap router or aggregator swap call on ${expect.contract ?? "expect.contract"}`);
  }
  const op = tx.operations.find((o) => o.type === "path_payment_strict_send" || o.type === "path_payment_strict_receive");
  return op ? pass("route", `classic ${op.type}`) : fail("route", "no path payment operation");
}

function checkBurn(entry: BridgeEntry, tx: StoredStellarTx): CheckResult {
  const burn = calls(tx).map(burnArgs).find((b) => b !== null);
  if (!burn) return fail("burn", `no deposit_for_burn call on the TokenMessengerMinter ${CCTP.tokenMessengerMinter}`);
  if (burn.destinationDomain !== CCTP.baseSepoliaDomain) return fail("burn", `destination domain ${burn.destinationDomain ?? "unreadable"}, not ${CCTP.baseSepoliaDomain} (Base Sepolia)`);
  return check(
    "burn",
    burn.mintRecipient === entry.bridge.evm_address,
    `deposit_for_burn to domain ${CCTP.baseSepoliaDomain}, mint_recipient ${entry.bridge.evm_address}`,
    `mint_recipient is ${burn.mintRecipient ?? "not an EVM address"}, not the registered ${entry.bridge.evm_address}`,
  );
}

/** A positive decimal amount as Horizon writes it ("922337203685.4775807"); "0.0000000" removes a trustline. */
const positiveAmount = (s: string | undefined): boolean => s !== undefined && /^\d+(?:\.\d+)?$/.test(s) && /[1-9]/.test(s);

/** The owner's USDC trustline (plan 10, Week 1): a change_trust by the owner for Circle's testnet USDC with a limit above 0. */
function checkTrustline(entry: OwnerEntry, tx: StoredStellarTx): CheckResult {
  const ops = tx.operations.filter((o) => o.type === "change_trust");
  const usdc = ops.find((o) => o.asset_code === USDC.code && o.asset_issuer === USDC.issuer && (o.trustor ?? o.source_account ?? tx.transaction.source_account) === entry.owner);
  if (!usdc) {
    const seen = ops.map((o) => `${o.asset_code ?? "?"}:${o.asset_issuer ?? "?"} by ${o.trustor ?? o.source_account ?? tx.transaction.source_account}`);
    return fail("trustline", `no change_trust by the owner for ${USDC.code} from ${USDC.issuer} (change_trust: ${list(seen)})`);
  }
  return check("trustline", positiveAmount(usdc.limit), `${USDC.code} trustline from ${USDC.issuer}, limit ${usdc.limit}`, `the ${USDC.code} trustline's limit is ${usdc.limit ?? "missing"}: a limit of 0 removes it`);
}

function checkGrantValue(entry: OwnerEntry & { rules_hash: string }, tx: StoredStellarTx): CheckResult {
  const value = grantRecordValue(tx);
  if (value === null) return fail("grant_value", `no manage_data ${GRANT_DATA_NAME} with a 32-byte value`);
  return check("grant_value", value === entry.rules_hash, `${GRANT_DATA_NAME} = ${shortHash(value)}`, `${GRANT_DATA_NAME} is ${value}, the manifest says ${entry.rules_hash}`);
}

/** What one transaction must show on Horizon (plan 10): success, date, owner, operation, contract, recipient, and the tool's own facts. */
export function checkStellarTx(entry: StellarEntry, tx: StoredStellarTx): CheckResult[] {
  const out: CheckResult[] = [
    check("successful", tx.transaction.successful, "successful", "the transaction failed"),
    check("date", stellarTxDate(tx) === entry.date, `ledger ${tx.transaction.ledger} closed ${tx.transaction.created_at}`, `the ledger closed ${tx.transaction.created_at}, the manifest says ${entry.date}`),
    checkOwner(entry, tx),
    checkOperation(entry.expect, tx),
  ];
  if (entry.expect.contract !== undefined || entry.expect.function !== undefined) out.push(checkContract(entry.expect, tx));
  if (entry.expect.recipient !== undefined) out.push(checkRecipient(entry.expect.recipient, tx));
  if ((entry.mode === "ask" || entry.mode === "auto") && entry.route !== undefined) out.push(checkRoute(entry.route, entry.expect, tx));
  if ((entry.mode === "ask" || entry.mode === "auto") && entry.bridge !== undefined) out.push(checkBurn(entry as BridgeEntry, tx));
  if (entry.mode === "owner" && entry.expect.op === "change_trust") out.push(checkTrustline(entry, tx));
  if (entry.mode === "owner" && entry.rules_hash !== undefined) out.push(checkGrantValue(entry as OwnerEntry & { rules_hash: string }, tx));
  return out;
}

/** A grant rules document: the rules themselves, or pera's public view ({ rules, rulesHash, … }). */
export function rulesFromBody(body: unknown): unknown {
  if (isPlainObject(body) && "rules" in body && "rulesHash" in body) return (body as { rules: unknown }).rules;
  return body;
}

export interface RulesSource {
  label: string;
  /** The JSON as published, or why it could not be read. */
  rules: { ok: true; value: unknown } | { ok: false; problem: string };
}

/**
 * The grant behind an auto transaction (plan 10): the grant transaction succeeded and is the owner's;
 * its on-chain pera.grant value is the manifest's rules_hash and sha256(JCS(rules)) recomputed with
 * @pera/policy from every rules source given; the rules name the owner's wallet, the manifest's
 * expiry, and the tool among autoTools.
 */
export function checkGrantRecord(entry: AutoEntry, grant: StoredStellarTx, sources: readonly RulesSource[]): CheckResult {
  const g = grant.transaction;
  if (!g.successful) return fail("grant_record", "the grant transaction failed");
  if (g.source_account !== entry.owner) return fail("grant_record", `the grant transaction's source is ${g.source_account}, not the owner`);
  const onChain = grantRecordValue(grant);
  if (onChain === null) return fail("grant_record", `the grant transaction writes no 32-byte ${GRANT_DATA_NAME} value`);
  if (onChain !== entry.rules_hash) return fail("grant_record", `${GRANT_DATA_NAME} is ${onChain}, the manifest's rules_hash is ${entry.rules_hash}`);
  let rules: GrantRules | null = null;
  for (const s of sources) {
    if (!s.rules.ok) return fail("grant_record", `${s.label}: ${s.rules.problem}`);
    const verified = verifyGrantRules(s.rules.value, onChain);
    if (!verified.ok) return fail("grant_record", `${s.label}: ${verified.reason === "hash_mismatch" ? `sha256(JCS(rules)) is not ${GRANT_DATA_NAME}` : verified.reason}`);
    rules ??= verified.rules;
  }
  if (!rules) return fail("grant_record", "no grant rules to recompute the hash from");
  if (rules.wallet !== entry.owner) return fail("grant_record", `the rules are for wallet ${rules.wallet}, not the owner`);
  if (rules.expiresAt !== entry.expires_at) return fail("grant_record", `the rules expire ${rules.expiresAt}, the manifest says ${entry.expires_at}`);
  if (!rules.autoTools.includes(entry.tool)) return fail("grant_record", `${entry.tool} is not among the grant's autoTools (${list(rules.autoTools)})`);
  return pass("grant_record", `${GRANT_DATA_NAME} ${shortHash(onChain)} = sha256(JCS(rules)) from ${sources.map((s) => s.label).join(" and ")}; wallet is the owner; ${entry.tool} in autoTools`);
}

/** The auto transaction lies after its grant transaction and before the grant's expiry. */
export function checkGrantWindow(entry: AutoEntry, tx: StoredStellarTx, grant: StoredStellarTx): CheckResult {
  const after = tx.transaction.ledger > grant.transaction.ledger;
  const before = Date.parse(tx.transaction.created_at) < Date.parse(entry.expires_at);
  if (!after) return fail("grant_window", `ledger ${tx.transaction.ledger} is not after the grant's ledger ${grant.transaction.ledger}`);
  if (!before) return fail("grant_window", `${tx.transaction.created_at} is not before the expiry ${entry.expires_at}`);
  return pass("grant_window", `ledger ${tx.transaction.ledger} after the grant's ${grant.transaction.ledger}; ${tx.transaction.created_at} before ${entry.expires_at}`);
}

/** The owner's SEP-53 signature over the pera: registration message that names this wallet and the EVM address. */
export function checkRegistration(entry: BridgeEntry): CheckResult {
  const { message, signature } = entry.bridge.registration;
  if (!isPeraMessage(message)) return fail("registration", 'the message does not start with "pera:", so an assistant could have signed it');
  const field = (label: string): string | null => {
    const line = message.split("\n").find((l) => l.startsWith(`${label}: `));
    return line === undefined ? null : line.slice(label.length + 2).trim();
  };
  const account = field("Stellar account");
  const evm = field("EVM address");
  if (account !== entry.owner) return fail("registration", `the message names Stellar account ${account ?? "(none)"}, not the owner`);
  if (evm === null || evm.toLowerCase() !== entry.bridge.evm_address) return fail("registration", `the message names EVM address ${evm ?? "(none)"}, not ${entry.bridge.evm_address}`);
  return check(
    "registration",
    verifySep53(entry.owner, message, signature),
    `SEP-53 signature by the owner over the registration of ${entry.bridge.evm_address}`,
    "the signature is not the owner's SEP-53 signature of this message",
  );
}
