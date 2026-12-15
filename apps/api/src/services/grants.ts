/**
 * The auto grant lifecycle (plan 5.6; SOW D2.8-D2.14):
 *
 *   draft → recorded → active → ended(expired | removed_by_owner | kill_switch | signer_missing |
 *                                     record_removed | replaced | abandoned)
 *
 * - create: rules from the current policy, the chosen assistants and the expiry → a draft and the
 *   unsigned manage_data("pera.grant", sha256(JCS(rules))) transaction the owner signs (D2.9).
 * - record: it must be exactly that transaction, signed by the owner over its testnet hash; pera submits
 *   it. The chain then holds this grant's hash, so the grant it held before ends as replaced.
 * - activate: pera's signer is on the wallet (Privy, D2.10) and pera.grant holds the hash (chain).
 * - kill, signerRemoved: the owner's exits (D2.13, D2.14). They end the grant at once, before any
 *   network read, so neither waits for the chain or Privy.
 * - signerCleared: chain-based cleanup once a grant is over (G2: pera cannot remove its signer itself).
 * - expire: the job (every 30 s and once at startup, before requests).
 *
 * pera signs nothing here: every transaction is the owner's, signed in the browser with their Privy
 * wallet (D1.14). Time comes from ctx.clock, the chain from ctx.stellar, and every lookup is scoped by
 * user, so another user's grant id is grant_not_found.
 */
import { errorMessage, isPeraError, PeraError, withKeyLock } from "@pera/core";
import {
  activateGrant,
  createGrantDraft,
  endGrant,
  getCurrentGrant,
  getGrant,
  getGrantForEvaluation,
  getPublicGrantByHash,
  GRANT_RECORDED_TTL_MS,
  listAgentTokensByIds,
  listGrantsForExpiry,
  markGrantRecorded,
  type GrantEndReason,
  type JsonObject,
} from "@pera/db";
import { buildGrantRules, grantRulesHash, type GrantRules } from "@pera/policy";
import type { SubmitResult } from "@pera/stellar";
import { attachSignature, buildGrantClearTx, buildGrantRecordTx, buildKillTx, inspectOwnerTx, verifySignature } from "@pera/stellar/pure";
import type { AppContext } from "../context";
import type { OwnerWallet } from "../tools/types";
import { GRANT_MAX_AGENTS, grantDurationMs, grantStateError, grantView, isInForce, recordFailedError, rulesMatchHash, type GrantRow } from "./grant-support";
import { loadPolicy } from "./loaders";
import type { EventType, EventsService, GrantsService } from "./types";

const RULES_HASH_RE = /^[0-9a-fA-F]{64}$/;

export function createGrantsService(ctx: AppContext, deps: { events: EventsService }): GrantsService {
  const nowMs = (): number => ctx.clock.now();
  const nowSec = (): number => Math.floor(ctx.clock.now() / 1000);

  /** Events are notifications: a failed emit is logged and never fails or undoes the change it reports. */
  async function emit(userId: string, type: EventType, payload: JsonObject): Promise<void> {
    try {
      await deps.events.emit(userId, type, payload);
    } catch (e) {
      ctx.log.warn({ userId, type, code: isPeraError(e) ? e.code : undefined, err: errorMessage(e) }, "grant event not emitted");
    }
  }

  const emitEnded = (g: GrantRow): Promise<void> => emit(g.userId, "grant.ended", { grantId: g.id, reason: g.endReason });

  async function requireGrant(userId: string, id: string): Promise<GrantRow> {
    const g = await getGrant<GrantRules>(ctx.db, userId, id);
    if (!g) throw new PeraError("grant_not_found", "No such grant.");
    return g;
  }

  /** The grant as it is now, after a guarded update lost a race (rows are never deleted; `g` if it is gone anyway). */
  const reread = async (g: GrantRow): Promise<GrantRow> => (await getGrant<GrantRules>(ctx.db, g.userId, g.id)) ?? g;

  /**
   * Ends a live grant with `reason` and emits grant.ended. Idempotent: an ended grant keeps its first
   * reason, and a concurrent ender (expiry job, signer check) wins without a second event.
   */
  async function endLive(g: GrantRow, reason: GrantEndReason): Promise<GrantRow> {
    if (g.status === "ended") return g;
    const ended = await endGrant<GrantRules>(ctx.db, { id: g.id, userId: g.userId, reason, now: new Date(nowMs()) });
    if (!ended) return reread(g);
    await emitEnded(ended);
    return ended;
  }

  /**
   * Refuses a grant pera must not act on whatever its status: stored rules that no longer hash to the
   * stored hash (edited in the database: the column alone is never trusted, plan 5.2) or that name
   * another wallet, and rules naming a signer pera no longer uses (the owner signed for that signer).
   */
  function assertRulesUsable(g: GrantRow, owner: OwnerWallet): void {
    if (!rulesMatchHash(g) || g.rules.wallet !== owner.address) {
      throw grantStateError("rules_mismatch", "The stored rules of this grant do not match what was signed for this wallet: create a new grant.", g);
    }
    if (g.signerId !== ctx.privy.signerId || g.rules.signerId !== ctx.privy.signerId) {
      throw grantStateError("signer_changed", "The grant names a signer pera no longer uses: create a new grant.", g);
    }
  }

  /** The owner's current sequence; an account that does not exist yet is wallet_not_funded (409). */
  async function accountSequence(address: string): Promise<string> {
    try {
      return await ctx.stellar.accountSequence(address);
    } catch (e) {
      if (isPeraError(e) && e.code === "account_not_found") {
        throw new PeraError("wallet_not_funded", "The account does not exist on testnet yet: fund it first (POST /v1/wallet/fund).");
      }
      throw e;
    }
  }

  /**
   * The token hashes of the assistants a new grant covers: the user's own tokens, none revoked or
   * expired. Another user's token id is simply unknown here (token_not_found).
   */
  async function agentTokenHashes(userId: string, ids: readonly string[]): Promise<string[]> {
    if (!Array.isArray(ids) || !ids.every((id) => typeof id === "string")) {
      throw new PeraError("invalid_agent_tokens", "agentTokenIds must be a list of agent token ids.");
    }
    const unique = [...new Set(ids)];
    if (unique.length === 0) throw new PeraError("invalid_agent_tokens", "Choose at least one assistant (agent token) the grant covers.");
    if (unique.length > GRANT_MAX_AGENTS) throw new PeraError("invalid_agent_tokens", `A grant covers at most ${GRANT_MAX_AGENTS} assistants.`);
    const tokens = await listAgentTokensByIds(ctx.db, userId, unique);
    const found = new Set(tokens.map((t) => t.id));
    const missing = unique.filter((id) => !found.has(id));
    if (missing.length > 0) throw new PeraError("token_not_found", "No such agent token.", { details: { ids: missing } });
    const now = nowMs();
    const revoked = tokens.filter((t) => t.revokedAt !== null).map((t) => t.id);
    const expired = tokens.filter((t) => t.revokedAt === null && t.expiresAt !== null && Date.parse(t.expiresAt) <= now).map((t) => t.id);
    if (revoked.length > 0 || expired.length > 0) {
      throw new PeraError("invalid_agent_tokens", "A revoked or expired agent token cannot be named in a grant: create a new token or choose another.", {
        details: { revoked, expired },
      });
    }
    return tokens.map((t) => t.tokenHash);
  }

  /**
   * Lands the owner-signed grant transaction. Its hash is looked up first: after submit_unknown the
   * dashboard sends the same transaction again, and one that landed meanwhile is never sent twice.
   */
  async function landRecord(owner: OwnerWallet, g: GrantRow, hashHex: string, signedXdr: string): Promise<SubmitResult> {
    const earlier = await ctx.stellar.lookup(hashHex);
    if (earlier.status === "success") {
      // It landed after all; but a later grant may have overwritten pera.grant since, and then this record is history.
      const onChain = await ctx.stellar.grantRecordHex(owner.address);
      if (onChain !== g.rulesHash) {
        throw grantStateError("record_superseded", "This grant's record landed earlier, but pera.grant has changed since: create a new grant.", g, {
          hash: earlier.hash,
        });
      }
      return earlier;
    }
    // One that landed and failed has spent its sequence: sending it again could only fail with tx_bad_seq.
    const result = earlier.status === "failed" ? earlier : await ctx.stellar.submit(signedXdr);
    if (result.status === "success") return result;
    if (result.status === "unknown") {
      throw new PeraError(
        "submit_unknown",
        "No outcome yet: the grant transaction may still land. Send the same transaction and signature again to finish recording; do not sign a new one.",
        { details: { hash: result.hash } },
      );
    }
    throw recordFailedError(result);
  }

  return {
    async create(user, input) {
      const durationMs = grantDurationMs(input, ctx.env.GRANT_MIN_SECONDS);
      const hashes = await agentTokenHashes(user.userId, input.agentTokenIds);
      const policy = await loadPolicy(ctx, user.userId);
      const now = nowMs();
      // buildGrantRules normalises exactly as verifyGrantRules expects in the browser (plan 6.2).
      const rules = buildGrantRules({
        policy,
        wallet: user.address,
        signerId: ctx.privy.signerId,
        agentTokenHashes: hashes,
        createdAt: new Date(now),
        expiresAt: new Date(now + durationMs),
      });
      const rulesHash = grantRulesHash(rules);
      // Read and built before the draft exists, so an unfunded account leaves no draft behind.
      const sequence = await accountSequence(user.address);
      const tx = buildGrantRecordTx({ owner: user.address, sequence, rulesHashHex: rulesHash, nowSec: Math.floor(now / 1000) });
      const draft = await createGrantDraft(ctx.db, { userId: user.userId, rules, rulesHash, signerId: rules.signerId, expiresAt: rules.expiresAt, now: new Date(now) });
      return { grant: grantView(draft), tx: { xdr: tx.xdr, hashHex: tx.hashHex } };
    },

    async record(user, id, input) {
      // One record at a time per user, so the order grant records land on chain is the order they are marked recorded.
      return withKeyLock(`pera:grant-record:${user.userId}`, async () => {
        const g = await requireGrant(user.userId, id);
        const inspection = inspectOwnerTx(input.xdr, { owner: user.address, kind: "grant", rulesHashHex: g.rulesHash, nowSec: nowSec() });
        if (g.status !== "draft") {
          // The same transaction again after it recorded this grant (a retry whose answer was lost): the same answer.
          if (g.manageDataTx !== null && inspection.hashHex === g.manageDataTx) return grantView(g);
          throw grantStateError("not_draft", `The grant is ${g.status}: only a draft can be recorded.`, g);
        }
        if (nowMs() >= Date.parse(g.expiresAt)) throw grantStateError("expired", "The grant expired before it was recorded: create a new one.", g);
        // Before the owner's transaction lands: a record of rules pera would refuse to activate only costs them a reserve.
        assertRulesUsable(g, user);
        if (!inspection.ok || inspection.hashHex === null) {
          throw new PeraError(
            "grant_tx_invalid",
            "This is not the grant transaction pera built for this grant (one manageData of pera.grant with its rules hash, from your account).",
            { details: { problems: inspection.problems } },
          );
        }
        // The hash is the testnet hash pera computed from the XDR; a signature over any other hash does not verify.
        if (!verifySignature(user.address, inspection.hashHex, input.signature)) {
          throw new PeraError("bad_signature", "The signature is not your wallet's signature over this transaction's testnet hash.");
        }
        const signed = attachSignature(input.xdr, user.address, input.signature);
        const landed = await landRecord(user, g, inspection.hashHex, signed);

        const marked = await markGrantRecorded<GrantRules>(ctx.db, { id: g.id, userId: user.userId, manageDataTx: landed.hash, now: new Date(nowMs()) });
        if (!marked) {
          const latest = await reread(g);
          throw grantStateError("changed", `The grant record is on chain, but the grant was ${latest.status} by then.`, latest, { hash: landed.hash });
        }
        await emit(user.userId, "grant.recorded", {
          grantId: marked.grant.id,
          rulesHash: marked.grant.rulesHash,
          manageDataTx: landed.hash,
          expiresAt: marked.grant.expiresAt,
        });
        for (const replaced of marked.replaced) await emitEnded(replaced);
        return grantView(marked.grant);
      });
    },

    async activate(user, id) {
      const g = await requireGrant(user.userId, id);
      if (g.status !== "recorded") throw grantStateError("not_recorded", `The grant is ${g.status}: only a recorded grant can be activated.`, g);
      const now = nowMs();
      if (now >= Date.parse(g.expiresAt)) throw grantStateError("expired", "The grant expired before it was activated: create a new one.", g);
      // The expiry job abandons it (plan 5.6); this does not depend on when the job last ran.
      if (g.recordedAt !== null && now - Date.parse(g.recordedAt) >= GRANT_RECORDED_TTL_MS) {
        throw grantStateError("activation_expired", "The grant was not activated within an hour of its record: create a new one.", g);
      }
      // The owner signed rules naming this signer and wallet; pera never signs under them otherwise.
      assertRulesUsable(g, user);

      const wallet = await ctx.privy.getWallet(user.privyWalletId);
      if (wallet.address !== user.address) {
        throw new PeraError("wallet_conflict", "Privy reports another address for this wallet.", { details: { walletId: user.privyWalletId } });
      }
      if (!wallet.additionalSigners.some((s) => s.signerId === ctx.privy.signerId)) {
        throw grantStateError("signer_not_added", "pera's signer is not on the wallet yet: add it (addSigners), then activate.", g);
      }
      // Read uncached from the chain: the hash the owner's account holds now, which the stored rules hash to (checked above).
      const onChain = await ctx.stellar.grantRecordHex(user.address);
      if (onChain !== g.rulesHash) {
        throw grantStateError("record_mismatch", "pera.grant on your account does not hold this grant's rules hash.", g, { onChain });
      }

      const active = await activateGrant<GrantRules>(ctx.db, { id: g.id, userId: user.userId, now: new Date(now) });
      if (!active) {
        const latest = await reread(g);
        throw grantStateError("changed", `The grant changed while it was being activated: it is ${latest.status} now.`, latest);
      }
      await emit(user.userId, "grant.activated", { grantId: active.id, expiresAt: active.expiresAt });
      return grantView(active);
    },

    async kill(user, id) {
      const g = await requireGrant(user.userId, id);
      // The database first: the grant is over for pera before any chain read that could fail (plan 5.6: either half works alone).
      const grant = await endLive(g, "kill_switch");
      const [sequence, onChain] = await Promise.all([accountSequence(user.address), ctx.stellar.grantRecordHex(user.address)]);
      // Deleting an absent entry fails the whole transaction, bump included: delete only what is there. The browser
      // reads pera.grant itself and expects exactly this shape. The delete is account-wide: whatever grant the chain
      // names stops allowing.
      const tx = buildKillTx({ owner: user.address, sequence, recordPresent: onChain !== null, nowSec: nowSec() });
      return { grant: grantView(grant), tx: { xdr: tx.xdr, hashHex: tx.hashHex, bumpTo: tx.bumpTo } };
    },

    async signerRemoved(user, id) {
      const g = await requireGrant(user.userId, id);
      // Not checked against Privy: the owner says the signer is gone, and ending a grant is always safe.
      return grantView(await endLive(g, "removed_by_owner"));
    },

    async signerCleared(user, id) {
      const g = await requireGrant(user.userId, id);
      const [onChain, current] = await Promise.all([ctx.stellar.grantRecordHex(user.address), getCurrentGrant<GrantRules>(ctx.db, user.userId)]);
      const now = nowMs();
      // Plan 5.6: no cleanup while a grant is in force; the clear transaction would delete its record.
      if (current && isInForce(current, onChain, now)) {
        throw grantStateError(
          "valid_grant",
          "A grant is still in force (its record is on chain and it has not expired): end it with the kill switch or signer removal first.",
          current,
        );
      }
      // A recorded or active grant that is not in force is past its expiry or its record is gone: it ends now.
      // A draft never depended on pera's signer and stays as it is.
      const live = g.status === "recorded" || g.status === "active";
      const grant = live ? await endLive(g, now >= Date.parse(g.expiresAt) ? "expired" : "record_removed") : g;
      if (onChain === null) return { grant: grantView(grant), tx: null };
      const tx = buildGrantClearTx({ owner: user.address, sequence: await accountSequence(user.address), nowSec: nowSec() });
      return { grant: grantView(grant), tx: { xdr: tx.xdr, hashHex: tx.hashHex } };
    },

    /**
     * The grant evaluate() sees (getGrantForEvaluation): the recorded or active grant, else the newest
     * ended one (so the dashboard shows an expired grant and can clean up after it), else the newest
     * draft. A newer unsigned draft never hides the grant that is on chain.
     */
    async current(userId) {
      const g = await getGrantForEvaluation<GrantRules>(ctx.db, userId);
      return g ? grantView(g) : null;
    },

    async publicByHash(rulesHash) {
      if (typeof rulesHash !== "string" || !RULES_HASH_RE.test(rulesHash)) return null;
      const hash = rulesHash.toLowerCase();
      const g = await getPublicGrantByHash<GrantRules>(ctx.db, hash);
      // Only grants that reached the chain: a draft, or a grant ended before its record landed, never did.
      if (!g || g.manageDataTx === null || g.rulesHash !== hash) return null;
      // Rules that no longer hash to the value asked for are not served: anyone re-hashing them would get another value.
      if (!rulesMatchHash(g)) {
        ctx.log.warn({ grantId: g.id }, "stored grant rules no longer hash to their rules_hash; not published");
        return null;
      }
      return { rules: g.rules, rulesHash: g.rulesHash, status: g.status, manageDataTx: g.manageDataTx };
    },

    async end(userId, id, reason) {
      const ended = await endGrant<GrantRules>(ctx.db, { id, userId, reason, now: new Date(nowMs()) });
      if (ended) await emitEnded(ended);
    },

    async expire() {
      const now = new Date(nowMs());
      const due = await listGrantsForExpiry<GrantRules>(ctx.db, now);
      let changed = 0;
      let failure: { error: unknown } | null = null;
      for (const { grant, reason } of due) {
        try {
          // Guarded by the status the listing saw, so a concurrent change (activation, kill) wins.
          const ended = await endGrant<GrantRules>(ctx.db, { id: grant.id, userId: grant.userId, reason, from: [grant.status], now });
          if (!ended) continue;
          changed += 1;
          await emitEnded(ended);
        } catch (e) {
          failure ??= { error: e };
          ctx.log.error({ grantId: grant.id, code: isPeraError(e) ? e.code : undefined, err: errorMessage(e) }, "grant expiry failed");
        }
      }
      // The rest were still ended; the job and startup must see that one was not.
      if (failure) throw failure.error;
      return changed;
    },
  };
}
