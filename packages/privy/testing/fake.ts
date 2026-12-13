import { Keypair } from "@stellar/stellar-sdk";
import { PRIVY_ERROR, privyError, type PrivyOperation } from "../src/errors";
import { STELLAR_CHAIN_TYPE } from "../src/types";
import type { PrivyGateway, PrivyIdentity, PrivyLinkedAccount, PrivySigner, PrivyWallet, RawSignRequest, RawSignResult } from "../src/types";
import { normalizeHashHex, requireId, validateRawSignRequest } from "../src/validate";

export const FAKE_SIGNER_ID = "fake-pera-key-quorum";

/** Failures a test can inject. "signer_removed" is the race where the owner removes pera between the pre-flight read and raw_sign. */
export type FakeFailure = "unavailable" | "invalid_request" | "signer_removed" | "unexpected_response";

export interface FakeRawSignCall {
  walletId: string;
  hashHex: string;
  idempotencyKey: string;
  requestExpiryMs: number;
  outcome: "signed" | "replayed" | "rejected" | "failed";
}

interface FakeWalletState {
  id: string;
  address: string;
  chainType: string;
  ownerUserId: string;
  // Test-only ed25519 key standing in for the key Privy keeps in its TEE.
  keypair: Keypair;
  signers: PrivySigner[];
}

export interface FakePrivyGatewayOptions {
  signerId?: string;
  now?: () => number;
  /** Same switch as the real gateway (default true). */
  preflightSignerCheck?: boolean;
}

/**
 * In-memory stand-in for the real gateway with the same validation, error codes and error details,
 * so the offline suite exercises the pipeline exactly as production would see Privy.
 */
export class FakePrivyGateway implements PrivyGateway {
  readonly signerId: string;
  /** Every raw_sign that reached "Privy", in order. */
  readonly rawSignCalls: FakeRawSignCall[] = [];
  preflightSignerCheck: boolean;

  private readonly now: () => number;
  private readonly users = new Map<string, PrivyLinkedAccount[]>();
  private readonly tokens = new Map<string, string>();
  private readonly wallets = new Map<string, FakeWalletState>();
  private readonly idempotency = new Map<string, { walletId: string; hashHex: string; signatureHex: string }>();
  private readonly failures: Array<{ op: PrivyOperation; kind: FakeFailure }> = [];
  private sequence = 0;

  constructor(opts: FakePrivyGatewayOptions = {}) {
    this.signerId = opts.signerId ?? FAKE_SIGNER_ID;
    this.now = opts.now ?? Date.now;
    this.preflightSignerCheck = opts.preflightSignerCheck ?? true;
  }

  /** raw_sign requests sent with pera's key (same meaning as on the real gateway). */
  get rawSignCount(): number {
    return this.rawSignCalls.length;
  }

  // ── setup ────────────────────────────────────────────────────────────────

  addUser(userId = `did:privy:fake-user-${++this.sequence}`, linkedAccounts: PrivyLinkedAccount[] = [{ type: "email" }]): string {
    requireId(userId, "userId");
    if (!this.users.has(userId)) this.users.set(userId, [...linkedAccounts]);
    return userId;
  }

  issueIdentityToken(userId: string): string {
    if (!this.users.has(userId)) throw new Error(`fake: unknown user ${userId}`);
    const token = `fake-identity-token.${++this.sequence}.${userId}`;
    this.tokens.set(token, userId);
    return token;
  }

  revokeIdentityToken(token: string): void {
    this.tokens.delete(token);
  }

  /** User-owned wallet with a fresh test keypair; also linked to the user as an embedded wallet. */
  createWallet(userId: string, opts: { chainType?: string; keypair?: Keypair } = {}): { id: string; address: string } {
    const linked = this.users.get(userId);
    if (!linked) throw new Error(`fake: unknown user ${userId}`);
    const keypair = opts.keypair ?? Keypair.random();
    const wallet: FakeWalletState = {
      id: `fakewallet${++this.sequence}`,
      address: keypair.publicKey(),
      chainType: opts.chainType ?? STELLAR_CHAIN_TYPE,
      ownerUserId: userId,
      keypair,
      signers: [],
    };
    this.wallets.set(wallet.id, wallet);
    linked.push({ type: "wallet", address: wallet.address, chainType: wallet.chainType, walletId: wallet.id });
    return { id: wallet.id, address: wallet.address };
  }

  /** What the owner's addSigners does (defaults to pera's signer). */
  addSigner(walletId: string, signerId: string = this.signerId, overridePolicyIds: string[] = []): void {
    this.state(walletId).signers.push({ signerId, overridePolicyIds: [...overridePolicyIds] });
  }

  /** What the owner's removeSigners does: every additional signer goes. */
  removeSigners(walletId: string): void {
    this.state(walletId).signers = [];
  }

  /** Makes the next `times` calls of a Privy operation fail. "wallets.get" also hits hasSigner and the raw_sign pre-flight. */
  failNext(op: PrivyOperation, kind: FakeFailure, times = 1): void {
    for (let i = 0; i < times; i++) this.failures.push({ op, kind });
  }

  /** The owner's own signature, as signRawHash returns it in the browser. Never counted as a pera signature. */
  ownerSign(walletId: string, hashHex: string): string {
    return Buffer.from(this.state(walletId).keypair.sign(Buffer.from(normalizeHashHex(hashHex), "hex"))).toString("hex");
  }

  // ── PrivyGateway ─────────────────────────────────────────────────────────

  async verifyIdentityToken(token: string): Promise<PrivyIdentity> {
    this.consumeFailure("identity.verify");
    const userId = typeof token === "string" ? this.tokens.get(token) : undefined;
    if (!userId) throw privyError(PRIVY_ERROR.invalidIdentityToken, "Privy identity token is invalid or expired", { op: "identity.verify", reason: "invalid" });
    return { userId, linkedAccounts: (this.users.get(userId) ?? []).map((a) => ({ ...a })) };
  }

  async listWallets(userId: string, opts: { chainType?: string } = {}): Promise<PrivyWallet[]> {
    const user = requireId(userId, "userId");
    this.consumeFailure("wallets.list");
    return [...this.wallets.values()]
      .filter((w) => w.ownerUserId === user && (!opts.chainType || w.chainType === opts.chainType))
      .map((w) => this.snapshot(w));
  }

  async getWallet(walletId: string): Promise<PrivyWallet> {
    return this.snapshot(this.read(requireId(walletId, "walletId")));
  }

  async hasSigner(walletId: string, signerId: string): Promise<boolean> {
    const id = requireId(walletId, "walletId");
    const wanted = requireId(signerId, "signerId");
    return this.read(id).signers.some((s) => s.signerId === wanted);
  }

  async rawSign(walletId: string, req: RawSignRequest): Promise<RawSignResult> {
    const id = requireId(walletId, "walletId");
    const { hashHex, idempotencyKey, requestExpiryMs } = validateRawSignRequest(req, this.now());
    if (this.preflightSignerCheck) {
      const wallet = this.read(id);
      if (wallet.chainType !== STELLAR_CHAIN_TYPE) {
        throw privyError(PRIVY_ERROR.invalidRequest, "pera only signs with Stellar wallets", { op: "wallets.raw_sign", walletId: id, reason: "not_stellar" });
      }
      if (!this.listed(wallet)) {
        throw privyError(PRIVY_ERROR.signerMissing, "pera's signer is not on this wallet", { op: "wallets.raw_sign", walletId: id, reason: "signer_not_listed" });
      }
    }

    const call: FakeRawSignCall = { walletId: id, hashHex, idempotencyKey, requestExpiryMs, outcome: "failed" };
    this.rawSignCalls.push(call);

    const failure = this.takeFailure("wallets.raw_sign");
    if (failure === "signer_removed") {
      const wallet = this.wallets.get(id);
      if (wallet) wallet.signers = wallet.signers.filter((s) => s.signerId !== this.signerId);
      call.outcome = "rejected";
      throw this.signerRefused(id);
    }
    if (failure) throw this.failureError("wallets.raw_sign", failure, id);

    const wallet = this.wallets.get(id);
    if (!wallet) throw this.notFound("wallets.raw_sign", id);
    // Removal wins over a stored response: whether Privy checks signatures before its idempotency
    // replay is not documented, and the conservative order is the one the pipeline must survive.
    if (!this.listed(wallet)) {
      call.outcome = "rejected";
      throw this.signerRefused(id);
    }

    // Privy keeps idempotency keys for 24 h: same body → stored response, different body → 400.
    const previous = this.idempotency.get(idempotencyKey);
    if (previous) {
      if (previous.walletId !== id || previous.hashHex !== hashHex) {
        throw privyError(PRIVY_ERROR.invalidRequest, "Privy rejected wallets.raw_sign with 400", {
          op: "wallets.raw_sign",
          walletId: id,
          status: 400,
          reason: "idempotency_key_reused",
        });
      }
      call.outcome = "replayed";
      return { signatureHex: previous.signatureHex };
    }

    const signatureHex = Buffer.from(wallet.keypair.sign(Buffer.from(hashHex, "hex"))).toString("hex");
    this.idempotency.set(idempotencyKey, { walletId: id, hashHex, signatureHex });
    call.outcome = "signed";
    return { signatureHex };
  }

  // ── internals ────────────────────────────────────────────────────────────

  private state(walletId: string): FakeWalletState {
    const wallet = this.wallets.get(walletId);
    if (!wallet) throw new Error(`fake: unknown wallet ${walletId}`);
    return wallet;
  }

  /** A wallets.get as the real gateway does it: injectable failure, 404 for unknown ids. */
  private read(walletId: string): FakeWalletState {
    this.consumeFailure("wallets.get", walletId);
    const wallet = this.wallets.get(walletId);
    if (!wallet) throw this.notFound("wallets.get", walletId);
    return wallet;
  }

  private listed(wallet: FakeWalletState): boolean {
    return wallet.signers.some((s) => s.signerId === this.signerId);
  }

  private snapshot(w: FakeWalletState): PrivyWallet {
    return {
      id: w.id,
      address: w.address,
      chainType: w.chainType,
      ownerUserId: w.ownerUserId,
      additionalSigners: w.signers.map((s) => ({ signerId: s.signerId, overridePolicyIds: [...s.overridePolicyIds] })),
    };
  }

  private takeFailure(op: PrivyOperation): FakeFailure | undefined {
    const index = this.failures.findIndex((f) => f.op === op);
    if (index === -1) return undefined;
    const [failure] = this.failures.splice(index, 1);
    return failure?.kind;
  }

  private consumeFailure(op: PrivyOperation, walletId?: string): void {
    const failure = this.takeFailure(op);
    if (failure) throw this.failureError(op, failure, walletId);
  }

  private failureError(op: PrivyOperation, kind: FakeFailure, walletId?: string) {
    const wallet = walletId ? { walletId } : {};
    switch (kind) {
      case "unavailable":
        return privyError(PRIVY_ERROR.unavailable, `Privy ${op} failed with 503`, { op, status: 503, ...wallet });
      case "invalid_request":
        return privyError(PRIVY_ERROR.invalidRequest, `Privy rejected ${op} with 400`, { op, status: 400, ...wallet });
      case "unexpected_response":
        return privyError(PRIVY_ERROR.unexpectedResponse, `Privy ${op} returned an unusable response`, { op, ...wallet });
      case "signer_removed":
        return walletId ? this.signerRefused(walletId) : privyError(PRIVY_ERROR.signerMissing, "signer removed", { op });
    }
  }

  private signerRefused(walletId: string) {
    // Body code as Privy's error reference names it for valid-but-unauthorised signatures (live code recorded by the Day-1 gate).
    return privyError(PRIVY_ERROR.signerMissing, "Privy refused pera's authorization key for this wallet", {
      op: "wallets.raw_sign",
      walletId,
      status: 401,
      privyCode: "zero_correct_authorization_signatures",
    });
  }

  private notFound(op: PrivyOperation, walletId: string) {
    return privyError(PRIVY_ERROR.invalidRequest, `Privy rejected ${op} with 404`, { op, status: 404, walletId });
  }
}
