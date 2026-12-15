/**
 * The auto grant lifecycle (plan 5.6) against the FakeChain and FakePrivyGateway. The owner signs with
 * their own wallet key (TestOwner.sign, the browser's signRawHash), pera's signer is added and removed
 * like the dashboard's addSigners/removeSigners, and every transaction pera hands out is checked the
 * way the browser checks it (plan 6.2) before the owner signs and submits it.
 */
import { Writable } from "node:stream";
import { isPeraError, PeraError, REDACT_PATHS } from "@pera/core";
import { stellarTxUrl } from "@pera/core/explorer";
import {
  activateGrant,
  confirmBridgeDestination,
  createBridgeDestination,
  endGrant,
  getGrant,
  insertPolicy,
  listGrants,
  revokeAgentToken,
  type Db,
  type GrantEndReason,
} from "@pera/db";
import { TEST_DB_TIMEOUT_MS } from "@pera/db/testing";
import { buildGrantRules, DAY_MS, GRANT_MAX_MS, grantRulesHash, verifyGrantRules, type GrantRules } from "@pera/policy";
import { attachSignature, buildGrantRecordTx, GRANT_DATA_NAME, GRANT_MEMO, inspectOwnerTx, KILL_SEQUENCE_BUMP, OWNER_TX_TIMEOUT_SEC } from "@pera/stellar/pure";
import { Account, Memo, Networks, Operation, TransactionBuilder, xdr } from "@stellar/stellar-sdk";
import pino from "pino";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { StellarGateway } from "../context";
import { buildTestContext, recordingEvents, type RecordingEvents, type TestContext, type TestOwner } from "../testing";
import { createGrantsService } from "./grants";
import { loadPolicy } from "./loaders";
import type { EventsService, GrantsService, GrantView } from "./types";

type OwnerTxOut = { xdr: string; hashHex: string };
type Created = { grant: GrantView; tx: OwnerTxOut };
type Duration = { days?: number; seconds?: number };

const HOUR_MS = 60 * 60 * 1000;
const OTHER_HASH = "ab".repeat(32);

async function errOf(p: Promise<unknown>): Promise<PeraError> {
  try {
    await p;
  } catch (e) {
    if (isPeraError(e)) return e;
    throw e;
  }
  throw new Error("expected a PeraError rejection");
}

/** A pino logger writing JSON lines into memory, with the production redaction. */
function memoryLogger() {
  const lines: string[] = [];
  const stream = new Writable({
    write(chunk, _encoding, done) {
      lines.push(...String(chunk).split("\n").filter(Boolean));
      done();
    },
  });
  const log = pino({ level: "debug", redact: { paths: REDACT_PATHS, censor: "[redacted]" } }, stream);
  return { log, lines, records: () => lines.map((l) => JSON.parse(l) as Record<string, unknown>) };
}

type QueryHook = (sql: string, params: readonly unknown[] | undefined, run: () => Promise<unknown[]>) => Promise<unknown[]>;

/** `db` with every query() going through `hook` (to fail a statement or interleave a concurrent change). */
function hookedDb(db: Db, hook: QueryHook): Db {
  return new Proxy(db, {
    get(target, prop) {
      if (prop === "query") return (sql: string, params?: readonly unknown[]) => hook(sql, params, () => target.query(sql, params));
      const value: unknown = Reflect.get(target, prop, target);
      return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
    },
  });
}

const isEndGrantOf = (sql: string, params: readonly unknown[] | undefined, id: string): boolean =>
  sql.includes("update grants set status = 'ended'") && params?.[0] === id;

/**
 * One test context (PGlite, FakeChain, FakePrivyGateway, ManualClock) per describe, a fresh
 * service and recorded events per test, and the owner-side steps of the flow.
 */
function useGrantsHarness() {
  let tc!: TestContext;
  let events!: RecordingEvents;
  let service!: GrantsService;

  beforeAll(async () => {
    tc = await buildTestContext();
  }, TEST_DB_TIMEOUT_MS);
  afterAll(async () => {
    await tc?.close();
  });
  beforeEach(() => {
    events = recordingEvents({ clock: tc.clock });
    service = createGrantsService(tc.ctx, { events });
  });

  const nowSec = (): number => Math.floor(tc.clock.now() / 1000);
  const isoNow = (): string => new Date(tc.clock.now()).toISOString();
  /** The record body the dashboard sends: the unsigned XDR and the owner's signature over pera's hash. */
  const signed = (owner: TestOwner, tx: OwnerTxOut) => ({ xdr: tx.xdr, signature: owner.sign(tx.hashHex) });

  async function draft(owner: TestOwner, input: Duration = {}): Promise<Created> {
    const { caller } = await tc.createAgent(owner.userId);
    return service.create(owner.wallet, { ...input, agentTokenIds: [caller.tokenId] });
  }

  async function recorded(owner: TestOwner, input: Duration = {}): Promise<Created> {
    const c = await draft(owner, input);
    return { ...c, grant: await service.record(owner.wallet, c.grant.id, signed(owner, c.tx)) };
  }

  /** What the dashboard's addSigners does, once. */
  async function ensureSigner(owner: TestOwner): Promise<void> {
    const wallet = await tc.privy.getWallet(owner.wallet.privyWalletId);
    if (!wallet.additionalSigners.some((s) => s.signerId === tc.privy.signerId)) tc.privy.addSigner(owner.wallet.privyWalletId);
  }

  async function active(owner: TestOwner, input: Duration = {}): Promise<Created> {
    const r = await recorded(owner, input);
    await ensureSigner(owner);
    return { ...r, grant: await service.activate(owner.wallet, r.grant.id) };
  }

  /** The browser's half: the owner signs a transaction pera returned and sends it to the network itself. */
  const ownerSubmits = (owner: TestOwner, tx: OwnerTxOut) => tc.chain.submit(attachSignature(tx.xdr, owner.wallet.address, owner.sign(tx.hashHex)));
  const chainRecord = (owner: TestOwner) => tc.chain.grantRecordHex(owner.wallet.address);
  const stored = (owner: TestOwner, id: string) => getGrant<GrantRules>(tc.db, owner.userId, id);
  const submissionsOf = (hash: string) => tc.chain.submissions.filter((s) => s.hash === hash);
  const eventsOf = (owner: TestOwner) => events.forUser(owner.userId).map((e) => [e.type, e.payload]);

  /** The FakeChain with some gateway methods replaced (to fail a read or interleave a concurrent change). */
  function stellarWith(overrides: Partial<StellarGateway>): StellarGateway {
    return new Proxy(tc.chain as StellarGateway, {
      get(target, prop) {
        const replaced = (overrides as Record<PropertyKey, unknown>)[prop];
        if (replaced !== undefined) return replaced;
        const value: unknown = Reflect.get(target, prop, target);
        return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
      },
    });
  }

  /** Edits a stored grant behind the service's back, as a database edit would (plan 5.2 must catch it). */
  async function tamperRules(owner: TestOwner, id: string, change: (rules: GrantRules) => GrantRules, opts: { rehash?: boolean } = {}): Promise<void> {
    const g = await stored(owner, id);
    if (!g) throw new Error("tamperRules: no such grant");
    const rules = change(structuredClone(g.rules));
    const hash = opts.rehash ? grantRulesHash(rules) : g.rulesHash;
    await tc.db.query("update grants set rules = $3::jsonb, rules_hash = $4 where id = $1 and user_id = $2", [id, owner.userId, JSON.stringify(rules), hash]);
  }

  const setSignerColumn = (owner: TestOwner, id: string, signerId: string) =>
    tc.db.query("update grants set signer_id = $3 where id = $1 and user_id = $2", [id, owner.userId, signerId]);

  /** Everything the dashboard verifies before the owner signs a grant transaction (plan 6.2); [] when it would sign. */
  function browserProblems(owner: TestOwner, out: Created, sequence: string): string[] {
    const problems: string[] = [];
    // The browser re-hashes the JSON it received, never the API's rulesHash field.
    const json = JSON.parse(JSON.stringify(out.grant.rules)) as unknown;
    const shown = verifyGrantRules(json, out.grant.rulesHash);
    if (!shown.ok) return [`rules: ${shown.reason}`];
    const r = shown.rules;
    if (r.wallet !== owner.wallet.address) problems.push("rules.wallet");
    if (r.network !== "stellar:testnet") problems.push("rules.network");
    if (r.signerId !== tc.privy.signerId) problems.push("rules.signerId");
    if (Math.abs(Date.parse(r.createdAt) - tc.clock.now()) > 5 * 60_000) problems.push("rules.createdAt");
    if (Date.parse(r.expiresAt) - Date.parse(r.createdAt) > GRANT_MAX_MS) problems.push("rules.expiresAt");
    const inspection = inspectOwnerTx(out.tx.xdr, {
      owner: owner.wallet.address,
      kind: "grant",
      rulesHashHex: grantRulesHash(r),
      hashHex: out.tx.hashHex,
      sequence,
      nowSec: nowSec(),
    });
    return [...problems, ...inspection.problems];
  }

  return {
    get tc() {
      return tc;
    },
    get events() {
      return events;
    },
    get service() {
      return service;
    },
    nowSec,
    isoNow,
    signed,
    draft,
    recorded,
    ensureSigner,
    active,
    ownerSubmits,
    chainRecord,
    stored,
    submissionsOf,
    eventsOf,
    stellarWith,
    tamperRules,
    setSignerColumn,
    browserProblems,
  };
}

describe("createGrantsService", () => {
  const h = useGrantsHarness();

  describe("full lifecycle", () => {
    it("create → record → activate → kill → signer removed → cleanup, with the owner signing everything and pera signing nothing", async () => {
      const { tc, service } = h;
      const owner = await tc.createOwner();
      const address = owner.wallet.address;
      const { caller } = await tc.createAgent(owner.userId);
      const rawSigns = tc.privy.rawSignCount;

      // create: the draft and the unsigned grant transaction.
      const startSeq = await tc.chain.accountSequence(address);
      const created = await service.create(owner.wallet, { days: 3, agentTokenIds: [caller.tokenId] });
      expect(created.grant.status).toBe("draft");
      expect(h.browserProblems(owner, created, startSeq)).toEqual([]);

      // record: the owner signs pera's hash, pera submits, pera.grant now holds the rules hash.
      const recordedView = await service.record(owner.wallet, created.grant.id, h.signed(owner, created.tx));
      expect(recordedView).toMatchObject({ status: "recorded", manageDataTx: created.tx.hashHex });
      expect(await h.chainRecord(owner)).toBe(created.grant.rulesHash);
      expect(tc.chain.sequenceOf(address)).toBe(BigInt(startSeq) + 1n);

      // activate: pera's signer on the wallet and the hash on chain.
      tc.privy.addSigner(owner.wallet.privyWalletId);
      const activeView = await service.activate(owner.wallet, created.grant.id);
      expect(activeView.status).toBe("active");
      expect(await service.current(owner.userId)).toEqual(activeView);

      // kill: ended at once; the owner's kill transaction deletes pera.grant and bumps the sequence.
      const killed = await service.kill(owner.wallet, created.grant.id);
      expect(killed.grant).toMatchObject({ status: "ended", endReason: "kill_switch" });
      tc.privy.removeSigners(owner.wallet.privyWalletId);
      expect((await h.ownerSubmits(owner, killed.tx)).status).toBe("success");
      expect(await h.chainRecord(owner)).toBeNull();
      expect(tc.chain.sequenceOf(address)).toBe(BigInt(killed.tx.bumpTo));

      // The browser reports the signer removal and the cleanup; nothing is left to clear.
      expect((await service.signerRemoved(owner.wallet, created.grant.id)).endReason).toBe("kill_switch");
      const cleared = await service.signerCleared(owner.wallet, created.grant.id);
      expect(cleared).toEqual({ grant: killed.grant, tx: null });

      expect(h.eventsOf(owner)).toEqual([
        ["grant.recorded", { grantId: created.grant.id, rulesHash: created.grant.rulesHash, manageDataTx: created.tx.hashHex, expiresAt: created.grant.expiresAt }],
        ["grant.activated", { grantId: created.grant.id, expiresAt: created.grant.expiresAt }],
        ["grant.ended", { grantId: created.grant.id, reason: "kill_switch" }],
      ]);
      expect(tc.privy.rawSignCount).toBe(rawSigns);
    });
  });

  describe("create", () => {
    it("builds the rules from the current policy, stores a draft and returns the grant transaction the browser accepts", async () => {
      const { tc, service, events } = h;
      const owner = await tc.createOwner();
      const { caller } = await tc.createAgent(owner.userId);
      const sequence = await tc.chain.accountSequence(owner.wallet.address);

      const out = await service.create(owner.wallet, { agentTokenIds: [caller.tokenId] });

      const now = tc.clock.now();
      expect(out.grant).toMatchObject({
        status: "draft",
        endReason: null,
        signerId: tc.privy.signerId,
        manageDataTx: null,
        createdAt: h.isoNow(),
        recordedAt: null,
        activatedAt: null,
        endedAt: null,
        explorer: null,
      });
      // Exactly buildGrantRules over the current policy (here the deployment default), 7 days by default.
      const expected = buildGrantRules({
        policy: await loadPolicy(tc.ctx, owner.userId),
        wallet: owner.wallet.address,
        signerId: tc.privy.signerId,
        agentTokenHashes: [caller.tokenHash],
        createdAt: new Date(now),
        expiresAt: new Date(now + 7 * DAY_MS),
      });
      expect(out.grant.rules).toEqual(expected);
      expect(out.grant.expiresAt).toBe(expected.expiresAt);
      expect(out.grant.rulesHash).toBe(grantRulesHash(expected));
      expect(h.browserProblems(owner, out, sequence)).toEqual([]);

      expect(await h.stored(owner, out.grant.id)).toMatchObject({ status: "draft", rulesHash: out.grant.rulesHash, rules: expected });
      // Nothing is on chain or announced before the owner signs.
      expect(await h.chainRecord(owner)).toBeNull();
      expect(events.events).toEqual([]);
    });

    it("takes days from 1 to 30 and, where GRANT_MIN_SECONDS is set, seconds", async () => {
      const { tc, service } = h;
      const owner = await tc.createOwner();
      const { caller } = await tc.createAgent(owner.userId);
      const span = (g: GrantView) => Date.parse(g.rules.expiresAt) - Date.parse(g.rules.createdAt);

      for (const days of [1, 30]) {
        expect(span((await service.create(owner.wallet, { days, agentTokenIds: [caller.tokenId] })).grant)).toBe(days * DAY_MS);
      }
      // The test env sets GRANT_MIN_SECONDS=1.
      expect(span((await service.create(owner.wallet, { seconds: 90, agentTokenIds: [caller.tokenId] })).grant)).toBe(90_000);
    });

    it("refuses durations outside the rules with invalid_grant_duration and stores nothing", async () => {
      const { tc, service } = h;
      const owner = await tc.createOwner();
      const { caller } = await tc.createAgent(owner.userId);
      const bad: Duration[] = [
        { days: 0 },
        { days: 31 },
        { days: 1.5 },
        { days: -1 },
        { days: Number.NaN },
        { days: 7, seconds: 60 },
        { seconds: 0 },
        { seconds: 1.5 },
        { seconds: 30 * 86_400 + 1 },
      ];
      for (const input of bad) {
        expect((await errOf(service.create(owner.wallet, { ...input, agentTokenIds: [caller.tokenId] }))).code, JSON.stringify(input)).toBe("invalid_grant_duration");
      }
      expect(await listGrants(tc.db, owner.userId)).toEqual([]);
    });

    it("refuses seconds unless GRANT_MIN_SECONDS is set, and below it when it is", async () => {
      const { tc, events } = h;
      const owner = await tc.createOwner();
      const { caller } = await tc.createAgent(owner.userId);
      const agentTokenIds = [caller.tokenId];

      const daysOnly = createGrantsService({ ...tc.ctx, env: { ...tc.ctx.env, GRANT_MIN_SECONDS: undefined } }, { events });
      const refused = await errOf(daysOnly.create(owner.wallet, { seconds: 3600, agentTokenIds }));
      expect(refused.code).toBe("invalid_grant_duration");
      expect(refused.message).toMatch(/days/);
      expect((await daysOnly.create(owner.wallet, { days: 2, agentTokenIds })).grant.status).toBe("draft");

      const min60 = createGrantsService({ ...tc.ctx, env: { ...tc.ctx.env, GRANT_MIN_SECONDS: 60 } }, { events });
      expect((await errOf(min60.create(owner.wallet, { seconds: 59, agentTokenIds }))).code).toBe("invalid_grant_duration");
      expect((await min60.create(owner.wallet, { seconds: 60, agentTokenIds })).grant.status).toBe("draft");
    });

    it("names each chosen assistant once, sorted, by token hash", async () => {
      const { tc, service } = h;
      const owner = await tc.createOwner();
      const one = await tc.createAgent(owner.userId, { name: "one" });
      const two = await tc.createAgent(owner.userId, { name: "two" });

      const out = await service.create(owner.wallet, { agentTokenIds: [two.caller.tokenId, one.caller.tokenId, two.caller.tokenId] });

      expect(out.grant.rules.agentTokenHashes).toEqual([one.caller.tokenHash, two.caller.tokenHash].sort());
    });

    it("refuses an empty, oversized, unknown, foreign, revoked or expired assistant list and stores nothing", async () => {
      const { tc, service } = h;
      const owner = await tc.createOwner();
      const other = await tc.createOwner();
      const { caller: good } = await tc.createAgent(owner.userId);
      const { caller: foreign } = await tc.createAgent(other.userId);
      const { caller: revoked } = await tc.createAgent(owner.userId);
      await revokeAgentToken(tc.db, { userId: owner.userId, id: revoked.tokenId, now: new Date(tc.clock.now()) });
      const { caller: expired } = await tc.createAgent(owner.userId, { expiresAt: new Date(tc.clock.now() - 1_000) });
      const create = (agentTokenIds: string[]) => errOf(service.create(owner.wallet, { agentTokenIds }));

      expect((await create([])).code).toBe("invalid_agent_tokens");
      expect((await create(Array.from({ length: 21 }, (_, i) => `token-${i}`))).code).toBe("invalid_agent_tokens");
      expect(await create([good.tokenId, "no-such-token"])).toMatchObject({ code: "token_not_found", details: { ids: ["no-such-token"] } });
      expect(await create([foreign.tokenId])).toMatchObject({ code: "token_not_found", details: { ids: [foreign.tokenId] } });
      expect(await create([good.tokenId, revoked.tokenId])).toMatchObject({ code: "invalid_agent_tokens", details: { revoked: [revoked.tokenId], expired: [] } });
      expect(await create([expired.tokenId])).toMatchObject({ code: "invalid_agent_tokens", details: { revoked: [], expired: [expired.tokenId] } });
      expect((await errOf(service.create(owner.wallet, { agentTokenIds: "nope" as unknown as string[] }))).code).toBe("invalid_agent_tokens");
      expect(await listGrants(tc.db, owner.userId)).toEqual([]);
    });

    it("copies the stored policy and the confirmed bridge destination into the rules", async () => {
      const { tc, service } = h;
      const owner = await tc.createOwner();
      const { caller } = await tc.createAgent(owner.userId);
      const now = new Date(tc.clock.now());
      const base = await loadPolicy(tc.ctx, owner.userId);
      await insertPolicy(tc.db, { userId: owner.userId, rules: { ...base, autoTools: ["sign", "pay"], bridgeDestination: null }, now });
      const destination = await createBridgeDestination(tc.db, { userId: owner.userId, evmAddress: "0xAbCdEf0123456789aBcDeF0123456789AbCdEf01", message: "pera: bridge to Base", now });
      await confirmBridgeDestination(tc.db, { id: destination.id, userId: owner.userId, signature: "sep53-signature", now });

      const out = await service.create(owner.wallet, { agentTokenIds: [caller.tokenId] });

      expect(out.grant.rules.autoTools).toEqual(["pay", "sign"]);
      expect(out.grant.rules.bridgeDestination).toBe("0xabcdef0123456789abcdef0123456789abcdef01");
      expect(verifyGrantRules(JSON.parse(JSON.stringify(out.grant.rules)), out.grant.rulesHash).ok).toBe(true);
    });

    it("refuses an account that is not on testnet yet (wallet_not_funded) and stores nothing", async () => {
      const { tc, service } = h;
      const owner = await tc.createOwner({ fund: false });
      const { caller } = await tc.createAgent(owner.userId);

      expect((await errOf(service.create(owner.wallet, { agentTokenIds: [caller.tokenId] }))).code).toBe("wallet_not_funded");
      expect(await listGrants(tc.db, owner.userId)).toEqual([]);
    });
  });

  describe("record", () => {
    it("submits exactly the owner-signed grant transaction: pera.grant holds the rules hash and the draft is recorded", async () => {
      const { tc, service } = h;
      const owner = await tc.createOwner();
      const c = await h.draft(owner);

      const grant = await service.record(owner.wallet, c.grant.id, h.signed(owner, c.tx));

      expect(grant).toMatchObject({
        id: c.grant.id,
        status: "recorded",
        manageDataTx: c.tx.hashHex,
        recordedAt: h.isoNow(),
        explorer: stellarTxUrl(c.tx.hashHex),
        rules: c.grant.rules,
      });
      expect(tc.chain.data(owner.wallet.address, GRANT_DATA_NAME)?.toString("hex")).toBe(c.grant.rulesHash);
      expect(h.submissionsOf(c.tx.hashHex).map((s) => s.result.status)).toEqual(["success"]);
      expect(h.eventsOf(owner)).toEqual([
        ["grant.recorded", { grantId: c.grant.id, rulesHash: c.grant.rulesHash, manageDataTx: c.tx.hashHex, expiresAt: c.grant.expiresAt }],
      ]);
    });

    it("refuses transactions that are not this grant's (name, value, source, operation source, extra operation, memo, XDR) without submitting", async () => {
      const { tc, service, events } = h;
      const owner = await tc.createOwner();
      const other = await tc.createOwner();
      const address = owner.wallet.address;
      const c = await h.draft(owner);
      const sibling = await h.draft(owner);
      const sequence = await tc.chain.accountSequence(address);
      const hashBytes = Buffer.from(c.grant.rulesHash, "hex");

      const built = (source: string, ops: xdr.Operation[], memo: Memo | null = Memo.text(GRANT_MEMO)): OwnerTxOut => {
        const builder = new TransactionBuilder(new Account(source, sequence), {
          fee: "100",
          networkPassphrase: Networks.TESTNET,
          timebounds: { minTime: 0, maxTime: h.nowSec() + OWNER_TX_TIMEOUT_SEC },
          ...(memo ? { memo } : {}),
        });
        for (const op of ops) builder.addOperation(op);
        const tx = builder.build();
        return { xdr: tx.toXDR(), hashHex: Buffer.from(tx.hash()).toString("hex") };
      };
      const grantOp = (opts: { name?: string; source?: string } = {}) =>
        Operation.manageData({ name: opts.name ?? GRANT_DATA_NAME, value: hashBytes, ...(opts.source ? { source: opts.source } : {}) });

      const cases: Array<[string, OwnerTxOut]> = [
        ["wrong_name", built(address, [grantOp({ name: "pera.other" })])],
        ["wrong_value", buildGrantRecordTx({ owner: address, sequence, rulesHashHex: OTHER_HASH, nowSec: h.nowSec() })],
        ["wrong_value", sibling.tx],
        ["wrong_source", buildGrantRecordTx({ owner: other.wallet.address, sequence: await tc.chain.accountSequence(other.wallet.address), rulesHashHex: c.grant.rulesHash, nowSec: h.nowSec() })],
        ["op_source", built(address, [grantOp({ source: other.wallet.address })])],
        ["op_count", built(address, [grantOp(), Operation.manageData({ name: "pera.extra", value: "x" })])],
        ["wrong_memo", built(address, [grantOp()], null)],
        ["invalid_xdr", { xdr: "AAAA-not-a-transaction", hashHex: "00".repeat(32) }],
      ];
      const submitted = tc.chain.submissions.length;
      for (const [problem, tx] of cases) {
        const err = await errOf(service.record(owner.wallet, c.grant.id, h.signed(owner, tx)));
        expect(err.code, problem).toBe("grant_tx_invalid");
        expect((err.details?.problems as string[]).some((p) => p.startsWith(`${problem}:`)), problem).toBe(true);
      }

      expect(tc.chain.submissions.length).toBe(submitted);
      expect((await h.stored(owner, c.grant.id))?.status).toBe("draft");
      expect(await h.chainRecord(owner)).toBeNull();
      expect(events.events).toEqual([]);
    });

    it("refuses a signature that is not the owner's over the testnet hash, including one made for another network", async () => {
      const { tc, service, events } = h;
      const owner = await tc.createOwner();
      const other = await tc.createOwner();
      const c = await h.draft(owner);

      // The envelope carries no passphrase: the same XDR on the public network has another hash.
      const onPublic = TransactionBuilder.fromXDR(c.tx.xdr, Networks.PUBLIC);
      const publicHash = Buffer.from(onPublic.hash()).toString("hex");
      expect(onPublic.toXDR()).toBe(c.tx.xdr);
      expect(publicHash).not.toBe(c.tx.hashHex);

      const submitted = tc.chain.submissions.length;
      for (const signature of [owner.sign(publicHash), other.sign(c.tx.hashHex), "not-a-signature", "00".repeat(64)]) {
        expect((await errOf(service.record(owner.wallet, c.grant.id, { xdr: c.tx.xdr, signature }))).code).toBe("bad_signature");
      }
      expect(tc.chain.submissions.length).toBe(submitted);
      expect((await h.stored(owner, c.grant.id))?.status).toBe("draft");
      expect(events.events).toEqual([]);
    });

    it("reports a refused submission with the network's result code and keeps the draft, which a later retry records", async () => {
      const { tc, service, events } = h;
      const owner = await tc.createOwner();
      const c = await h.draft(owner);
      tc.chain.failNext({ resultCode: "tx_bad_seq" });

      const err = await errOf(service.record(owner.wallet, c.grant.id, h.signed(owner, c.tx)));

      expect(err).toMatchObject({ code: "tx_bad_seq", details: { hash: c.tx.hashHex, resultCode: "tx_bad_seq", rejected: true } });
      expect(err.message).toMatch(/create the grant again/);
      expect((await h.stored(owner, c.grant.id))?.status).toBe("draft");
      expect(await h.chainRecord(owner)).toBeNull();
      expect(events.events).toEqual([]);
      // A refused envelope consumed nothing: the same signed transaction still lands.
      expect((await service.record(owner.wallet, c.grant.id, h.signed(owner, c.tx))).status).toBe("recorded");
    });

    it("reports tx_too_late once the transaction's five-minute window has passed", async () => {
      const { tc, service } = h;
      const owner = await tc.createOwner();
      const c = await h.draft(owner);
      tc.clock.advance((OWNER_TX_TIMEOUT_SEC + 1) * 1000);

      const err = await errOf(service.record(owner.wallet, c.grant.id, h.signed(owner, c.tx)));

      expect(err.code).toBe("tx_too_late");
      expect(err.message).toMatch(/create the grant again/);
      expect((await h.stored(owner, c.grant.id))?.status).toBe("draft");
      expect(await h.chainRecord(owner)).toBeNull();
    });

    it("reports an applied failure (fee charged) and never sends that transaction again", async () => {
      const { tc, service } = h;
      const owner = await tc.createOwner();
      const c = await h.draft(owner);
      tc.chain.failNext({ resultCode: "tx_failed", operationCodes: ["op_low_reserve"] });

      const first = await errOf(service.record(owner.wallet, c.grant.id, h.signed(owner, c.tx)));
      expect(first).toMatchObject({ code: "tx_failed", details: { hash: c.tx.hashHex, operationCodes: ["op_low_reserve"], rejected: false } });

      const again = await errOf(service.record(owner.wallet, c.grant.id, h.signed(owner, c.tx)));
      expect(again.code).toBe("tx_failed");
      expect(h.submissionsOf(c.tx.hashHex)).toHaveLength(1);
      expect((await h.stored(owner, c.grant.id))?.status).toBe("draft");
    });

    it("answers submit_unknown with the hash, then finishes on the retry without sending a landed transaction twice", async () => {
      const { tc, service } = h;
      const owner = await tc.createOwner();
      const c = await h.draft(owner);
      tc.chain.timeoutNext({ applied: true });

      const err = await errOf(service.record(owner.wallet, c.grant.id, h.signed(owner, c.tx)));
      expect(err).toMatchObject({ code: "submit_unknown", details: { hash: c.tx.hashHex } });
      expect((await h.stored(owner, c.grant.id))?.status).toBe("draft");
      expect(h.eventsOf(owner)).toEqual([]);

      const grant = await service.record(owner.wallet, c.grant.id, h.signed(owner, c.tx));
      expect(grant).toMatchObject({ status: "recorded", manageDataTx: c.tx.hashHex });
      expect(h.submissionsOf(c.tx.hashHex)).toHaveLength(1);
      expect(h.events.ofType("grant.recorded", owner.userId)).toHaveLength(1);
    });

    it("sends the transaction again after submit_unknown when it never landed", async () => {
      const { tc, service } = h;
      const owner = await tc.createOwner();
      const c = await h.draft(owner);
      tc.chain.timeoutNext({ applied: false });

      expect((await errOf(service.record(owner.wallet, c.grant.id, h.signed(owner, c.tx)))).code).toBe("submit_unknown");
      expect(await h.chainRecord(owner)).toBeNull();

      expect((await service.record(owner.wallet, c.grant.id, h.signed(owner, c.tx))).status).toBe("recorded");
      expect(h.submissionsOf(c.tx.hashHex).map((s) => s.result.status)).toEqual(["unknown", "success"]);
      expect(await h.chainRecord(owner)).toBe(c.grant.rulesHash);
    });

    it("does not finish a record whose late landing pera.grant no longer shows (record_superseded)", async () => {
      const { tc, service } = h;
      const owner = await tc.createOwner();
      const c = await h.draft(owner);
      tc.chain.timeoutNext({ applied: true });
      expect((await errOf(service.record(owner.wallet, c.grant.id, h.signed(owner, c.tx)))).code).toBe("submit_unknown");
      tc.chain.setData(owner.wallet.address, GRANT_DATA_NAME, Buffer.from(OTHER_HASH, "hex"));

      const err = await errOf(service.record(owner.wallet, c.grant.id, h.signed(owner, c.tx)));

      expect(err).toMatchObject({ code: "grant_state", details: { reason: "record_superseded", grantId: c.grant.id, hash: c.tx.hashHex } });
      expect((await h.stored(owner, c.grant.id))?.status).toBe("draft");
    });

    it("answers a repeated record of the same transaction with the grant, without a second submission or event", async () => {
      const { tc, service } = h;
      const owner = await tc.createOwner();
      const c = await h.draft(owner);
      const body = h.signed(owner, c.tx);
      const first = await service.record(owner.wallet, c.grant.id, body);

      expect(await service.record(owner.wallet, c.grant.id, body)).toEqual(first);
      // Once activated, the same answer: the grant as it is.
      await h.ensureSigner(owner);
      const activeView = await service.activate(owner.wallet, c.grant.id);
      expect(await service.record(owner.wallet, c.grant.id, body)).toEqual(activeView);

      expect(h.submissionsOf(c.tx.hashHex)).toHaveLength(1);
      expect(h.events.ofType("grant.recorded", owner.userId)).toHaveLength(1);
    });

    it("refuses another transaction for a grant that is no longer a draft (not_draft)", async () => {
      const { tc, service } = h;
      const owner = await tc.createOwner();
      const r = await h.recorded(owner);
      const later = await h.draft(owner);

      const err = await errOf(service.record(owner.wallet, r.grant.id, h.signed(owner, later.tx)));

      expect(err).toMatchObject({ code: "grant_state", details: { reason: "not_draft", grantId: r.grant.id, status: "recorded" } });
    });

    it("refuses a draft past its expiry before submitting anything", async () => {
      const { tc, service } = h;
      const owner = await tc.createOwner();
      const c = await h.draft(owner, { seconds: 30 });
      tc.clock.advance(30_000);
      const submitted = tc.chain.submissions.length;

      const err = await errOf(service.record(owner.wallet, c.grant.id, h.signed(owner, c.tx)));

      expect(err).toMatchObject({ code: "grant_state", details: { reason: "expired" } });
      expect(tc.chain.submissions.length).toBe(submitted);
    });

    it("refuses stored rules that were edited, that name another wallet, or a signer pera no longer uses", async () => {
      const { tc, service } = h;
      const owner = await tc.createOwner();
      const other = await tc.createOwner();
      const submitted = tc.chain.submissions.length;

      const edited = await h.draft(owner);
      await h.tamperRules(owner, edited.grant.id, (r) => ({ ...r, autoTools: ["pay", "sign"] }));
      expect(await errOf(service.record(owner.wallet, edited.grant.id, h.signed(owner, edited.tx)))).toMatchObject({
        code: "grant_state",
        details: { reason: "rules_mismatch" },
      });

      // Consistent with its own hash, but for another wallet.
      const moved = await h.draft(owner);
      await h.tamperRules(owner, moved.grant.id, (r) => ({ ...r, wallet: other.wallet.address }), { rehash: true });
      expect(await errOf(service.record(owner.wallet, moved.grant.id, h.signed(owner, moved.tx)))).toMatchObject({
        code: "grant_state",
        details: { reason: "rules_mismatch" },
      });

      const rotated = await h.draft(owner);
      await h.setSignerColumn(owner, rotated.grant.id, "retired-key-quorum");
      expect(await errOf(service.record(owner.wallet, rotated.grant.id, h.signed(owner, rotated.tx)))).toMatchObject({
        code: "grant_state",
        details: { reason: "signer_changed" },
      });

      expect(tc.chain.submissions.length).toBe(submitted);
      expect(await h.chainRecord(owner)).toBeNull();
    });

    it("serialises records per user: of two drafts built on one sequence the first lands and the second is tx_bad_seq", async () => {
      const { tc, service } = h;
      const owner = await tc.createOwner();
      const a = await h.draft(owner);
      const b = await h.draft(owner);

      const [ra, rb] = await Promise.allSettled([
        service.record(owner.wallet, a.grant.id, h.signed(owner, a.tx)),
        service.record(owner.wallet, b.grant.id, h.signed(owner, b.tx)),
      ]);

      expect(ra.status === "fulfilled" && ra.value.status).toBe("recorded");
      expect(rb.status === "rejected" && isPeraError(rb.reason) && rb.reason.code).toBe("tx_bad_seq");
      expect((await h.stored(owner, b.grant.id))?.status).toBe("draft");
      expect(await h.chainRecord(owner)).toBe(a.grant.rulesHash);
      expect((await service.current(owner.userId))?.id).toBe(a.grant.id);
    });

    it("records a draft once when the same record arrives twice at the same time", async () => {
      const { tc, service } = h;
      const owner = await tc.createOwner();
      const c = await h.draft(owner);
      const body = h.signed(owner, c.tx);

      const [x, y] = await Promise.all([service.record(owner.wallet, c.grant.id, body), service.record(owner.wallet, c.grant.id, body)]);

      expect(x.status).toBe("recorded");
      expect(y).toEqual(x);
      expect(h.submissionsOf(c.tx.hashHex)).toHaveLength(1);
      expect(h.events.ofType("grant.recorded", owner.userId)).toHaveLength(1);
    });

    it("ends the active grant as replaced when a new record lands", async () => {
      const { tc, service, events } = h;
      const owner = await tc.createOwner();
      const a = await h.active(owner);
      const b = await h.draft(owner);
      events.clear();

      const grant = await service.record(owner.wallet, b.grant.id, h.signed(owner, b.tx));

      expect(grant.status).toBe("recorded");
      expect(await h.stored(owner, a.grant.id)).toMatchObject({ status: "ended", endReason: "replaced" });
      expect(await h.chainRecord(owner)).toBe(b.grant.rulesHash);
      expect(h.eventsOf(owner)).toEqual([
        ["grant.recorded", { grantId: b.grant.id, rulesHash: b.grant.rulesHash, manageDataTx: b.tx.hashHex, expiresAt: b.grant.expiresAt }],
        ["grant.ended", { grantId: a.grant.id, reason: "replaced" }],
      ]);
      expect((await service.current(owner.userId))?.id).toBe(b.grant.id);
    });

    it("reports a grant ended while its record was landing (grant_state changed); the record is left for cleanup", async () => {
      const { tc, events } = h;
      const owner = await tc.createOwner();
      const c = await h.draft(owner);
      const racing = createGrantsService(
        {
          ...tc.ctx,
          stellar: h.stellarWith({
            submit: async (signedXdr: string) => {
              // The owner hits the kill switch while the record is in flight.
              await endGrant(tc.db, { id: c.grant.id, userId: owner.userId, reason: "kill_switch", now: new Date(tc.clock.now()) });
              return tc.chain.submit(signedXdr);
            },
          }),
        },
        { events },
      );

      const err = await errOf(racing.record(owner.wallet, c.grant.id, h.signed(owner, c.tx)));

      expect(err).toMatchObject({ code: "grant_state", details: { reason: "changed", status: "ended", hash: c.tx.hashHex } });
      expect(await h.chainRecord(owner)).toBe(c.grant.rulesHash);
      expect(events.ofType("grant.recorded")).toEqual([]);
      // No grant is in force, so the cleanup offers to delete the stray record.
      expect((await h.service.signerCleared(owner.wallet, c.grant.id)).tx).not.toBeNull();
    });

    it("keeps the record when the event cannot be emitted, and logs that without the signature", async () => {
      const { tc } = h;
      const owner = await tc.createOwner();
      const { caller } = await tc.createAgent(owner.userId);
      const mem = memoryLogger();
      const broken: EventsService = {
        ...recordingEvents({ clock: tc.clock }),
        emit: async () => {
          throw new Error("events table unavailable");
        },
      };
      const quiet = createGrantsService({ ...tc.ctx, log: mem.log }, { events: broken });
      const c = await quiet.create(owner.wallet, { agentTokenIds: [caller.tokenId] });
      const signature = owner.sign(c.tx.hashHex);

      const grant = await quiet.record(owner.wallet, c.grant.id, { xdr: c.tx.xdr, signature });

      expect(grant.status).toBe("recorded");
      const warnings = mem.records().filter((r) => r.msg === "grant event not emitted");
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toMatchObject({ userId: owner.userId, type: "grant.recorded", err: "events table unavailable" });
      expect(mem.lines.join("\n")).not.toContain(signature);
    });
  });

  describe("activate", () => {
    it("activates a recorded grant once pera's signer is on the wallet and pera.grant holds its hash", async () => {
      const { tc, service, events } = h;
      const owner = await tc.createOwner();
      const r = await h.recorded(owner);
      tc.privy.addSigner(owner.wallet.privyWalletId);
      events.clear();

      const grant = await service.activate(owner.wallet, r.grant.id);

      expect(grant).toMatchObject({ id: r.grant.id, status: "active", activatedAt: h.isoNow(), manageDataTx: r.tx.hashHex });
      expect(h.eventsOf(owner)).toEqual([["grant.activated", { grantId: r.grant.id, expiresAt: r.grant.expiresAt }]]);
    });

    it("refuses while pera's signer is not on the wallet (signer_not_added) and keeps the grant recorded", async () => {
      const { tc, service, events } = h;
      const owner = await tc.createOwner();
      const r = await h.recorded(owner);
      events.clear();

      expect(await errOf(service.activate(owner.wallet, r.grant.id))).toMatchObject({ code: "grant_state", details: { reason: "signer_not_added" } });
      // Another signer is not pera's.
      tc.privy.addSigner(owner.wallet.privyWalletId, "someone-elses-key-quorum");
      expect(await errOf(service.activate(owner.wallet, r.grant.id))).toMatchObject({ code: "grant_state", details: { reason: "signer_not_added" } });

      expect((await h.stored(owner, r.grant.id))?.status).toBe("recorded");
      expect(events.events).toEqual([]);
    });

    it("refuses when pera.grant holds another hash or is gone (record_mismatch)", async () => {
      const { tc, service } = h;
      const owner = await tc.createOwner();
      const r = await h.recorded(owner);
      await h.ensureSigner(owner);

      tc.chain.setData(owner.wallet.address, GRANT_DATA_NAME, Buffer.from(OTHER_HASH, "hex"));
      expect(await errOf(service.activate(owner.wallet, r.grant.id))).toMatchObject({
        code: "grant_state",
        details: { reason: "record_mismatch", onChain: OTHER_HASH },
      });
      tc.chain.setData(owner.wallet.address, GRANT_DATA_NAME, null);
      expect(await errOf(service.activate(owner.wallet, r.grant.id))).toMatchObject({
        code: "grant_state",
        details: { reason: "record_mismatch", onChain: null },
      });
      expect((await h.stored(owner, r.grant.id))?.status).toBe("recorded");
    });

    it("refuses a grant that is not recorded: a draft, an active grant, an ended grant", async () => {
      const { tc, service } = h;
      const owner = await tc.createOwner();
      const notRecorded = { code: "grant_state", details: { reason: "not_recorded" } };

      const d = await h.draft(owner);
      expect(await errOf(service.activate(owner.wallet, d.grant.id))).toMatchObject({ ...notRecorded, details: { ...notRecorded.details, status: "draft" } });
      const a = await h.active(owner);
      expect(await errOf(service.activate(owner.wallet, a.grant.id))).toMatchObject({ ...notRecorded, details: { ...notRecorded.details, status: "active" } });
      await service.kill(owner.wallet, a.grant.id);
      expect(await errOf(service.activate(owner.wallet, a.grant.id))).toMatchObject({ ...notRecorded, details: { ...notRecorded.details, status: "ended" } });
    });

    it("refuses a recorded grant past its expiry", async () => {
      const { tc, service } = h;
      const owner = await tc.createOwner();
      const r = await h.recorded(owner, { seconds: 120 });
      await h.ensureSigner(owner);
      tc.clock.advance(120_000);

      expect(await errOf(service.activate(owner.wallet, r.grant.id))).toMatchObject({ code: "grant_state", details: { reason: "expired" } });
      expect((await h.stored(owner, r.grant.id))?.status).toBe("recorded");
    });

    it("refuses a recorded grant not activated within an hour of its record (activation_expired), whenever the job last ran", async () => {
      const { tc, service } = h;
      const inTime = await tc.createOwner();
      const tooLate = await tc.createOwner();
      const a = await h.recorded(inTime);
      const b = await h.recorded(tooLate);
      await h.ensureSigner(inTime);
      await h.ensureSigner(tooLate);

      tc.clock.advance(HOUR_MS - 1);
      expect((await service.activate(inTime.wallet, a.grant.id)).status).toBe("active");
      tc.clock.advance(1);
      expect(await errOf(service.activate(tooLate.wallet, b.grant.id))).toMatchObject({
        code: "grant_state",
        details: { reason: "activation_expired", status: "recorded" },
      });
    });

    it("refuses stored rules that were edited or name a signer pera no longer uses", async () => {
      const { tc, service } = h;
      const owner = await tc.createOwner();
      await h.ensureSigner(owner);

      const edited = await h.recorded(owner);
      await h.tamperRules(owner, edited.grant.id, (r) => ({ ...r, autoTools: ["pay", "sign", "swap"] }));
      expect(await errOf(service.activate(owner.wallet, edited.grant.id))).toMatchObject({ code: "grant_state", details: { reason: "rules_mismatch" } });

      const rotated = await h.recorded(owner);
      await h.setSignerColumn(owner, rotated.grant.id, "retired-key-quorum");
      expect(await errOf(service.activate(owner.wallet, rotated.grant.id))).toMatchObject({ code: "grant_state", details: { reason: "signer_changed" } });
      expect((await h.stored(owner, rotated.grant.id))?.status).toBe("recorded");
    });

    it("passes Privy failures through and changes nothing", async () => {
      const { tc, service } = h;
      const owner = await tc.createOwner();
      const r = await h.recorded(owner);
      await h.ensureSigner(owner);
      tc.privy.failNext("wallets.get", "unavailable");

      expect((await errOf(service.activate(owner.wallet, r.grant.id))).code).toBe("privy_unavailable");
      expect((await h.stored(owner, r.grant.id))?.status).toBe("recorded");
      // The next attempt goes through.
      expect((await service.activate(owner.wallet, r.grant.id)).status).toBe("active");
    });

    it("refuses when Privy reports another address for the wallet (wallet_conflict)", async () => {
      const { tc, service } = h;
      const owner = await tc.createOwner();
      const other = await tc.createOwner();
      const r = await h.recorded(owner);
      tc.privy.addSigner(other.wallet.privyWalletId);

      const err = await errOf(service.activate({ ...owner.wallet, privyWalletId: other.wallet.privyWalletId }, r.grant.id));

      expect(err.code).toBe("wallet_conflict");
      expect((await h.stored(owner, r.grant.id))?.status).toBe("recorded");
    });

    it("reports a grant that ended while it was being activated (grant_state changed)", async () => {
      const { tc, events } = h;
      const owner = await tc.createOwner();
      const r = await h.recorded(owner);
      await h.ensureSigner(owner);
      const racing = createGrantsService(
        {
          ...tc.ctx,
          stellar: h.stellarWith({
            grantRecordHex: async (address: string) => {
              await endGrant(tc.db, { id: r.grant.id, userId: owner.userId, reason: "kill_switch", now: new Date(tc.clock.now()) });
              return tc.chain.grantRecordHex(address);
            },
          }),
        },
        { events },
      );

      const err = await errOf(racing.activate(owner.wallet, r.grant.id));

      expect(err).toMatchObject({ code: "grant_state", details: { reason: "changed", status: "ended" } });
      expect(events.ofType("grant.activated")).toEqual([]);
    });
  });

  describe("kill", () => {
    it("ends the grant at once and returns the kill transaction; owner-signed, it deletes pera.grant and bumps the sequence", async () => {
      const { tc, service, events } = h;
      const owner = await tc.createOwner();
      const address = owner.wallet.address;
      const a = await h.active(owner);
      events.clear();
      const sequence = await tc.chain.accountSequence(address);

      const out = await service.kill(owner.wallet, a.grant.id);

      expect(out.grant).toMatchObject({ id: a.grant.id, status: "ended", endReason: "kill_switch", endedAt: h.isoNow() });
      expect(h.eventsOf(owner)).toEqual([["grant.ended", { grantId: a.grant.id, reason: "kill_switch" }]]);
      expect(out.tx.bumpTo).toBe((BigInt(sequence) + 1n + KILL_SEQUENCE_BUMP).toString());
      expect(
        inspectOwnerTx(out.tx.xdr, { owner: address, kind: "kill", recordPresent: true, hashHex: out.tx.hashHex, sequence, nowSec: h.nowSec() }),
      ).toMatchObject({ ok: true, problems: [] });

      expect((await h.ownerSubmits(owner, out.tx)).status).toBe("success");
      expect(tc.chain.data(address, GRANT_DATA_NAME)).toBeNull();
      expect(tc.chain.sequenceOf(address)).toBe(BigInt(out.tx.bumpTo));
    });

    it("is idempotent: an ended grant keeps its reason, nothing is emitted, and a kill transaction is still returned", async () => {
      const { tc, service, events } = h;
      const owner = await tc.createOwner();
      const a = await h.active(owner);
      const first = await service.kill(owner.wallet, a.grant.id);
      events.clear();
      tc.clock.advance(1_000);

      const second = await service.kill(owner.wallet, a.grant.id);

      expect(second.grant).toEqual(first.grant);
      expect(second.tx.xdr).not.toBe("");
      expect(events.events).toEqual([]);

      // A grant that ended otherwise is not re-labelled.
      const b = await h.active(owner);
      await service.end(owner.userId, b.grant.id, "signer_missing");
      events.clear();
      expect((await service.kill(owner.wallet, b.grant.id)).grant.endReason).toBe("signer_missing");
      expect(events.events).toEqual([]);
    });

    it("returns a bump-only kill when pera.grant is absent; it lands and voids transactions built before it", async () => {
      const { tc, service } = h;
      const owner = await tc.createOwner();
      const address = owner.wallet.address;
      const c = await h.draft(owner);
      const sequence = await tc.chain.accountSequence(address);

      const out = await service.kill(owner.wallet, c.grant.id);

      expect(out.grant).toMatchObject({ status: "ended", endReason: "kill_switch" });
      expect(
        inspectOwnerTx(out.tx.xdr, { owner: address, kind: "kill", recordPresent: false, hashHex: out.tx.hashHex, sequence, nowSec: h.nowSec() }).ok,
      ).toBe(true);
      expect((await h.ownerSubmits(owner, out.tx)).status).toBe("success");
      expect(tc.chain.sequenceOf(address)).toBe(BigInt(out.tx.bumpTo));
      // The grant transaction signed earlier can no longer land.
      expect(await h.ownerSubmits(owner, c.tx)).toMatchObject({ status: "failed", resultCode: "tx_bad_seq" });
    });

    it("ends the grant even when the chain cannot be read, so the kill never waits for the network", async () => {
      const { tc, events } = h;
      const owner = await tc.createOwner();
      const a = await h.active(owner);
      events.clear();
      const offline = createGrantsService(
        {
          ...tc.ctx,
          stellar: h.stellarWith({
            grantRecordHex: async () => {
              throw new PeraError("horizon_unavailable", "Horizon did not answer");
            },
          }),
        },
        { events },
      );

      expect((await errOf(offline.kill(owner.wallet, a.grant.id))).code).toBe("horizon_unavailable");

      expect(await h.stored(owner, a.grant.id)).toMatchObject({ status: "ended", endReason: "kill_switch" });
      expect(h.eventsOf(owner)).toEqual([["grant.ended", { grantId: a.grant.id, reason: "kill_switch" }]]);
    });
  });

  describe("signerRemoved", () => {
    it("ends a live grant as removed_by_owner without asking Privy, and leaves an ended grant as it is", async () => {
      const { tc, service, events } = h;
      const owner = await tc.createOwner();
      const a = await h.active(owner);
      events.clear();

      // pera's signer is still on the wallet: the owner's word is enough to stop.
      const grant = await service.signerRemoved(owner.wallet, a.grant.id);
      expect(grant).toMatchObject({ status: "ended", endReason: "removed_by_owner" });
      expect(h.eventsOf(owner)).toEqual([["grant.ended", { grantId: a.grant.id, reason: "removed_by_owner" }]]);

      events.clear();
      expect(await service.signerRemoved(owner.wallet, a.grant.id)).toEqual(grant);
      const killed = await h.active(owner);
      await service.kill(owner.wallet, killed.grant.id);
      events.clear();
      expect((await service.signerRemoved(owner.wallet, killed.grant.id)).endReason).toBe("kill_switch");
      expect(events.events).toEqual([]);

      const d = await h.draft(owner);
      expect((await service.signerRemoved(owner.wallet, d.grant.id)).endReason).toBe("removed_by_owner");
    });
  });

  describe("signerCleared", () => {
    it("refuses while a grant is in force (valid_grant), even after the signer went without telling pera", async () => {
      const { tc, service } = h;
      const owner = await tc.createOwner();
      const old = await h.active(owner);
      await service.kill(owner.wallet, old.grant.id);
      const a = await h.active(owner);
      const valid = { code: "grant_state", details: { reason: "valid_grant", grantId: a.grant.id, status: "active" } };

      expect(await errOf(service.signerCleared(owner.wallet, a.grant.id))).toMatchObject(valid);
      // Asking about the old grant would still clear the current grant's record.
      expect(await errOf(service.signerCleared(owner.wallet, old.grant.id))).toMatchObject(valid);
      tc.privy.removeSigners(owner.wallet.privyWalletId);
      expect(await errOf(service.signerCleared(owner.wallet, a.grant.id))).toMatchObject(valid);
      expect((await h.stored(owner, a.grant.id))?.status).toBe("active");
    });

    it("offers the clear transaction after a kill whose transaction was never sent; owner-signed, it deletes pera.grant", async () => {
      const { tc, service, events } = h;
      const owner = await tc.createOwner();
      const address = owner.wallet.address;
      const a = await h.active(owner);
      const killed = await service.kill(owner.wallet, a.grant.id);
      tc.privy.removeSigners(owner.wallet.privyWalletId);
      events.clear();
      const sequence = await tc.chain.accountSequence(address);

      const out = await service.signerCleared(owner.wallet, a.grant.id);

      expect(out.grant).toEqual(killed.grant);
      expect(out.tx).not.toBeNull();
      const tx = out.tx!;
      expect(inspectOwnerTx(tx.xdr, { owner: address, kind: "grant_clear", hashHex: tx.hashHex, sequence, nowSec: h.nowSec() })).toMatchObject({
        ok: true,
        problems: [],
      });
      expect((await h.ownerSubmits(owner, tx)).status).toBe("success");
      expect(await h.chainRecord(owner)).toBeNull();
      expect(events.events).toEqual([]);

      expect((await service.signerCleared(owner.wallet, a.grant.id)).tx).toBeNull();
    });

    it("ends an active grant past its expiry as expired and offers the clear transaction (plan 7 case 5 cleanup)", async () => {
      const { tc, service, events } = h;
      const owner = await tc.createOwner();
      const a = await h.active(owner, { seconds: 60 });
      tc.clock.advance(60_000);
      events.clear();

      const out = await service.signerCleared(owner.wallet, a.grant.id);

      expect(out.grant).toMatchObject({ status: "ended", endReason: "expired" });
      expect(h.eventsOf(owner)).toEqual([["grant.ended", { grantId: a.grant.id, reason: "expired" }]]);
      expect((await h.ownerSubmits(owner, out.tx!)).status).toBe("success");
      expect(await h.chainRecord(owner)).toBeNull();
    });

    it("ends an active grant whose record the owner deleted as record_removed, with nothing left to clear", async () => {
      const { tc, service } = h;
      const owner = await tc.createOwner();
      const a = await h.active(owner);
      tc.chain.setData(owner.wallet.address, GRANT_DATA_NAME, null);

      const out = await service.signerCleared(owner.wallet, a.grant.id);

      expect(out).toEqual({ grant: expect.objectContaining({ status: "ended", endReason: "record_removed" }), tx: null });
      expect(h.events.ofType("grant.ended", owner.userId).map((e) => e.payload)).toEqual([{ grantId: a.grant.id, reason: "record_removed" }]);
    });

    it("leaves a draft as it is and offers nothing when no record is on chain", async () => {
      const { tc, service, events } = h;
      const owner = await tc.createOwner();
      const d = await h.draft(owner);

      expect(await service.signerCleared(owner.wallet, d.grant.id)).toEqual({ grant: d.grant, tx: null });
      expect(events.events).toEqual([]);
    });
  });

  describe("current", () => {
    it("shows nothing, then a draft, the recorded grant over a newer draft, and the ended grant evaluate() sees", async () => {
      const { tc, service } = h;
      const owner = await tc.createOwner();
      expect(await service.current(owner.userId)).toBeNull();

      const a = await h.draft(owner);
      expect(await service.current(owner.userId)).toEqual(a.grant);

      const recordedA = await service.record(owner.wallet, a.grant.id, h.signed(owner, a.tx));
      expect(recordedA.explorer).toBe(stellarTxUrl(a.tx.hashHex));
      tc.clock.advance(1_000);
      await h.draft(owner);
      expect(await service.current(owner.userId)).toEqual(recordedA);

      const killed = await service.kill(owner.wallet, a.grant.id);
      expect(await service.current(owner.userId)).toEqual(killed.grant);
    });
  });

  describe("publicByHash", () => {
    it("publishes the rules of a grant that reached the chain, which re-hash to the value asked for", async () => {
      const { tc, service } = h;
      const owner = await tc.createOwner();
      const r = await h.recorded(owner);

      const pub = await service.publicByHash(r.grant.rulesHash);

      expect(pub).toEqual({ rules: r.grant.rules, rulesHash: r.grant.rulesHash, status: "recorded", manageDataTx: r.tx.hashHex });
      expect(grantRulesHash(pub!.rules)).toBe(r.grant.rulesHash);
      expect(verifyGrantRules(JSON.parse(JSON.stringify(pub!.rules)), r.grant.rulesHash).ok).toBe(true);
      expect(await service.publicByHash(r.grant.rulesHash.toUpperCase())).toEqual(pub);

      // Still public after the grant ended: the record was on chain.
      await service.kill(owner.wallet, r.grant.id);
      expect((await service.publicByHash(r.grant.rulesHash))?.status).toBe("ended");
    });

    it("publishes nothing for a draft, a draft ended before its record, an unknown or malformed hash, or edited rules", async () => {
      const { tc, service } = h;
      const owner = await tc.createOwner();

      const d = await h.draft(owner);
      expect(await service.publicByHash(d.grant.rulesHash)).toBeNull();
      const killedDraft = await h.draft(owner);
      await service.kill(owner.wallet, killedDraft.grant.id);
      expect(await service.publicByHash(killedDraft.grant.rulesHash)).toBeNull();
      expect(await service.publicByHash("00".repeat(32))).toBeNull();
      expect(await service.publicByHash("not-a-hash")).toBeNull();

      const r = await h.recorded(owner);
      await h.tamperRules(owner, r.grant.id, (rules) => ({ ...rules, autoTools: ["pay", "sign", "swap", "write", "bridge"] }));
      expect(await service.publicByHash(r.grant.rulesHash)).toBeNull();
    });
  });

  describe("end", () => {
    it("ends a live grant once with the given reason and emits grant.ended only for that change (plan 7 case 6)", async () => {
      const { tc, service, events } = h;
      const owner = await tc.createOwner();
      const a = await h.active(owner);
      events.clear();

      await service.end(owner.userId, a.grant.id, "signer_missing");
      await service.end(owner.userId, a.grant.id, "signer_missing");
      await service.end(owner.userId, a.grant.id, "expired");

      expect(await h.stored(owner, a.grant.id)).toMatchObject({ status: "ended", endReason: "signer_missing" });
      expect(h.eventsOf(owner)).toEqual([["grant.ended", { grantId: a.grant.id, reason: "signer_missing" }]]);
    });

    it("does nothing for another user's grant or an unknown id, and refuses an unknown reason", async () => {
      const { tc, service, events } = h;
      const owner = await tc.createOwner();
      const other = await tc.createOwner();
      const a = await h.active(owner);
      events.clear();

      await service.end(other.userId, a.grant.id, "kill_switch");
      await service.end(owner.userId, "no-such-grant", "kill_switch");
      expect((await h.stored(owner, a.grant.id))?.status).toBe("active");
      expect(events.events).toEqual([]);

      expect((await errOf(service.end(owner.userId, a.grant.id, "bored" as GrantEndReason))).code).toBe("invalid_grant_end_reason");
    });
  });

  describe("another user's grant", () => {
    it("is grant_not_found for record, activate, kill, signerRemoved and signerCleared, and stays untouched", async () => {
      const { tc, service, events } = h;
      const alice = await tc.createOwner();
      const bob = await tc.createOwner();
      const draftA = await h.draft(alice);
      const activeA = await h.active(alice);
      events.clear();
      const submitted = tc.chain.submissions.length;

      const attempts: Array<[string, () => Promise<unknown>]> = [
        ["record", () => service.record(bob.wallet, draftA.grant.id, h.signed(bob, draftA.tx))],
        ["activate", () => service.activate(bob.wallet, activeA.grant.id)],
        ["kill", () => service.kill(bob.wallet, activeA.grant.id)],
        ["signerRemoved", () => service.signerRemoved(bob.wallet, activeA.grant.id)],
        ["signerCleared", () => service.signerCleared(bob.wallet, activeA.grant.id)],
      ];
      for (const [name, attempt] of attempts) {
        expect((await errOf(attempt())).code, name).toBe("grant_not_found");
      }

      expect((await h.stored(alice, draftA.grant.id))?.status).toBe("draft");
      expect((await h.stored(alice, activeA.grant.id))?.status).toBe("active");
      expect(tc.chain.submissions.length).toBe(submitted);
      expect(events.events).toEqual([]);
      expect(await service.current(bob.userId)).toBeNull();
    });
  });
});

describe("createGrantsService.expire (its own database and clock)", () => {
  const h = useGrantsHarness();

  it("abandons stale drafts and unactivated records, expires grants past expiresAt, one event per change, as the clock moves", async () => {
    const { tc, service, events } = h;
    const t0 = tc.clock.now();
    const draftOwner = await tc.createOwner();
    const recordOwner = await tc.createOwner();
    const shortOwner = await tc.createOwner();
    const shortDraftOwner = await tc.createOwner();
    const longOwner = await tc.createOwner();
    const stale = await h.draft(draftOwner);
    const unactivated = await h.recorded(recordOwner);
    const short = await h.active(shortOwner, { seconds: 600 });
    const shortDraft = await h.draft(shortDraftOwner, { seconds: 60 });
    const long = await h.active(longOwner);
    events.clear();
    const at = async (ms: number) => {
      tc.clock.set(t0 + ms);
      return service.expire();
    };
    const reasonOf = async (owner: TestOwner, id: string) => (await h.stored(owner, id))?.endReason ?? null;

    expect(await at(59_000)).toBe(0);
    // A short draft past its expiry can never become usable: expired, without waiting 24 h.
    expect(await at(60_000)).toBe(1);
    expect(await reasonOf(shortDraftOwner, shortDraft.grant.id)).toBe("expired");
    expect(await at(600_000)).toBe(1);
    expect(await h.stored(shortOwner, short.grant.id)).toMatchObject({ status: "ended", endReason: "expired", endedAt: h.isoNow() });
    // The signer stays on the wallet until the owner returns (G2, plan 7 case 5).
    expect((await tc.privy.getWallet(shortOwner.wallet.privyWalletId)).additionalSigners.map((s) => s.signerId)).toEqual([tc.privy.signerId]);
    expect(await at(HOUR_MS - 1)).toBe(0);
    expect(await at(HOUR_MS)).toBe(1);
    expect(await reasonOf(recordOwner, unactivated.grant.id)).toBe("abandoned");
    expect(await at(24 * HOUR_MS - 1)).toBe(0);
    expect(await at(24 * HOUR_MS)).toBe(1);
    expect(await reasonOf(draftOwner, stale.grant.id)).toBe("abandoned");
    // Nothing left to do; the 7-day grant activated in time is untouched.
    expect(await service.expire()).toBe(0);
    expect((await h.stored(longOwner, long.grant.id))?.status).toBe("active");

    expect(events.events.map((e) => [e.userId, e.type, e.payload])).toEqual([
      [shortDraftOwner.userId, "grant.ended", { grantId: shortDraft.grant.id, reason: "expired" }],
      [shortOwner.userId, "grant.ended", { grantId: short.grant.id, reason: "expired" }],
      [recordOwner.userId, "grant.ended", { grantId: unactivated.grant.id, reason: "abandoned" }],
      [draftOwner.userId, "grant.ended", { grantId: stale.grant.id, reason: "abandoned" }],
    ]);
  });

  it("never overwrites a concurrent change: a grant killed or activated after the listing keeps its state and is not counted", async () => {
    const { tc, events } = h;
    const killedOwner = await tc.createOwner();
    const activatedOwner = await tc.createOwner();
    const late = await h.recorded(activatedOwner);
    const short = await h.active(killedOwner, { seconds: 30 });
    // Past the short grant's expiry and the 1 h a recorded grant has to be activated.
    tc.clock.advance(HOUR_MS);
    events.clear();
    const racing = createGrantsService(
      {
        ...tc.ctx,
        db: hookedDb(tc.db, async (sql, _params, run) => {
          const rows = await run();
          // Between the job's listing and its updates: the owner kills one grant and activates the other.
          if (sql.includes("expiry_reason")) {
            const now = new Date(tc.clock.now());
            await endGrant(tc.db, { id: short.grant.id, userId: killedOwner.userId, reason: "kill_switch", now });
            await activateGrant(tc.db, { id: late.grant.id, userId: activatedOwner.userId, now });
          }
          return rows;
        }),
      },
      { events },
    );

    expect(await racing.expire()).toBe(0);
    expect(await h.stored(killedOwner, short.grant.id)).toMatchObject({ status: "ended", endReason: "kill_switch" });
    // Listed as an abandoned recorded grant, but active by the time of the update: not ended as abandoned.
    expect(await h.stored(activatedOwner, late.grant.id)).toMatchObject({ status: "active", endReason: null });
    expect(events.events).toEqual([]);
  });

  it("ends every other due grant when one fails, then reports the failure; the next run finishes the job", async () => {
    const { tc, service, events } = h;
    const ownerX = await tc.createOwner();
    const ownerY = await tc.createOwner();
    const x = await h.draft(ownerX, { seconds: 30 });
    const y = await h.draft(ownerY, { seconds: 30 });
    tc.clock.advance(30_000);
    events.clear();
    const flaky = createGrantsService(
      {
        ...tc.ctx,
        db: hookedDb(tc.db, async (sql, params, run) => {
          if (isEndGrantOf(sql, params, x.grant.id)) throw new Error("connection reset");
          return run();
        }),
      },
      { events },
    );

    await expect(flaky.expire()).rejects.toThrow("connection reset");
    expect((await h.stored(ownerX, x.grant.id))?.status).toBe("draft");
    expect(await h.stored(ownerY, y.grant.id)).toMatchObject({ status: "ended", endReason: "expired" });
    expect(events.events.map((e) => e.payload)).toEqual([{ grantId: y.grant.id, reason: "expired" }]);

    expect(await service.expire()).toBe(1);
    expect(await h.stored(ownerX, x.grant.id)).toMatchObject({ status: "ended", endReason: "expired" });
  });
});
