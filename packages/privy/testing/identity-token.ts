/**
 * Mints ES256 identity tokens shaped like Privy's (iss privy.io, aud = app id, linked_accounts as a JSON
 * string claim) with a throwaway P-256 key, so tests can run the real gateway's verification offline:
 * pass `publicKeyPem` as jwtVerificationKey, or serve `jwks` from a stubbed fetch.
 */
export interface TestIdentityIssuer {
  appId: string;
  kid: string;
  publicKeyPem: string;
  jwks: { keys: Array<Record<string, unknown>> };
  issue(input: IssueInput): Promise<string>;
}

export interface IssueInput {
  userId: string;
  /** Claim entries as Privy encodes them; see embeddedWalletClaim. null leaves the claim out, as in an access token. */
  linkedAccounts?: Array<Record<string, unknown>> | null;
  /** Merged into the payload last (e.g. { sid } for an access-token-shaped JWT). */
  extraClaims?: Record<string, unknown>;
  /** Seconds since epoch; defaults to now. */
  issuedAt?: number;
  expiresInSec?: number;
  audience?: string;
  issuer?: string;
  kid?: string;
}

const b64url = (bytes: Uint8Array | string) => Buffer.from(bytes).toString("base64url");

export async function createTestIdentityIssuer(opts: { appId: string; kid?: string }): Promise<TestIdentityIssuer> {
  const kid = opts.kid ?? "test-key-1";
  const { publicKey, privateKey } = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const spki = Buffer.from(await crypto.subtle.exportKey("spki", publicKey)).toString("base64");
  const jwk = await crypto.subtle.exportKey("jwk", publicKey);
  const publicKeyPem = `-----BEGIN PUBLIC KEY-----\n${spki.match(/.{1,64}/g)?.join("\n") ?? spki}\n-----END PUBLIC KEY-----\n`;

  return {
    appId: opts.appId,
    kid,
    publicKeyPem,
    jwks: { keys: [{ kty: "EC", crv: "P-256", x: jwk.x, y: jwk.y, kid, use: "sig", alg: "ES256" }] },
    async issue(input) {
      const iat = input.issuedAt ?? Math.floor(Date.now() / 1000);
      const header = { alg: "ES256", typ: "JWT", kid: input.kid ?? kid };
      const payload = {
        sub: input.userId,
        iss: input.issuer ?? "privy.io",
        aud: input.audience ?? opts.appId,
        iat,
        exp: iat + (input.expiresInSec ?? 3600),
        cr: String(iat - 86_400),
        ...(input.linkedAccounts === null ? {} : { linked_accounts: JSON.stringify(input.linkedAccounts ?? []) }),
        ...input.extraClaims,
      };
      const signingInput = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(payload))}`;
      const signature = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, privateKey, new TextEncoder().encode(signingInput));
      return `${signingInput}.${b64url(new Uint8Array(signature))}`;
    },
  };
}

/** A Privy embedded wallet entry of the identity token's linked_accounts claim. */
export const embeddedWalletClaim = (w: { walletId: string; address: string; chainType?: string }) => ({
  type: "wallet",
  wallet_client_type: "privy",
  id: w.walletId,
  address: w.address,
  chain_type: w.chainType ?? "stellar",
  lv: 1_765_000_000,
});

export const emailClaim = (address: string) => ({ type: "email", address, lv: 1_765_000_000 });
