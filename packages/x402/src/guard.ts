import { NETWORK_PASSPHRASE, PeraError, isContractId, isGAddress } from "@pera/core";
import { Address, hash, xdr } from "@stellar/stellar-sdk";

/** What one x402 auth entry may authorize, and nothing else (plan 5.4 pay, "ortak koruma"). */
export interface AuthEntryExpectation {
  /** The owner's G address: the transfer's `from` and, in CAP-71 preimages, the bound address. */
  owner: string;
  /** The offer's payee (G or C). */
  payTo: string;
  /** The offer's atomic amount (base-10 string). */
  amount: string;
  /** The offer's asset contract (USDC SAC). */
  asset: string;
  /** Highest acceptable signatureExpirationLedger (current ledger + 120; in auto also before the grant ends). */
  maxLedger: number;
}

export interface GuardedAuthEntry {
  /** The preimage that was checked (canonical base64 XDR). */
  preimageXdr: string;
  /** sha256 of the preimage bytes: the only thing that gets signed. */
  hash: Uint8Array;
  /** 64 lower-case hex characters, no 0x. */
  hashHex: string;
  arm: "sorobanAuthorization" | "sorobanAuthorizationWithAddress";
  signatureExpirationLedger: number;
  nonce: bigint;
}

/** A transfer preimage is a few hundred bytes; anything far larger is not one. */
const MAX_PREIMAGE_BASE64 = 8192;
const I128_MAX = (1n << 127n) - 1n;

const fail = (check: string, message: string): never => {
  throw new PeraError("x402_guard", `Refusing to sign the x402 authorization: ${message}`, { details: { check } });
};

const TESTNET_ID_HEX = Buffer.from(hash(NETWORK_PASSPHRASE)).toString("hex");

function addressOf(sc: xdr.ScAddress, check: string): string {
  try {
    return Address.fromScAddress(sc).toString();
  } catch {
    return fail(check, "unreadable address");
  }
}

function i128Of(v: xdr.ScVal): bigint | null {
  if (v.type !== "scvI128") return null;
  const { hi, lo } = v.i128;
  return (BigInt.asIntN(64, hi) << 64n) + BigInt.asUintN(64, lo);
}

/**
 * Decodes a HashIdPreimage handed to signAuthEntry and returns its hash only if it authorizes
 * exactly `asset.transfer(owner, payTo, amount)` on Stellar testnet, expiring by maxLedger, with no
 * sub-invocations. Both Soroban authorization arms are handled: the classic one
 * (ENVELOPE_TYPE_SOROBAN_AUTHORIZATION) and the CAP-71 one that binds the signer's address
 * (ENVELOPE_TYPE_SOROBAN_AUTHORIZATION_WITH_ADDRESS); every other arm is refused.
 * Throws PeraError("x402_guard") with details.check naming the failed check.
 */
export function guardAuthEntryPreimage(preimageXdr: string, expect: AuthEntryExpectation): GuardedAuthEntry {
  if (!isGAddress(expect.owner)) fail("expectation", "owner is not a G address");
  if (!(isGAddress(expect.payTo) || isContractId(expect.payTo))) fail("expectation", "payTo is not a G or C address");
  if (!isContractId(expect.asset)) fail("expectation", "asset is not a contract id");
  if (!/^[1-9][0-9]*$/.test(expect.amount) || BigInt(expect.amount) > I128_MAX) fail("expectation", "amount is not a positive i128");
  if (!(Number.isInteger(expect.maxLedger) && expect.maxLedger > 0 && expect.maxLedger <= 0xffffffff)) fail("expectation", "maxLedger is not a ledger number");

  if (typeof preimageXdr !== "string" || preimageXdr.length === 0 || preimageXdr.length > MAX_PREIMAGE_BASE64) fail("decode", "preimage size");
  let preimage: xdr.HashIdPreimage;
  try {
    preimage = xdr.HashIdPreimage.fromXdr(preimageXdr, "base64");
  } catch {
    return fail("decode", "not a HashIdPreimage");
  }
  // Re-encoding must give back the input: what is signed is exactly what was checked.
  const canonical = preimage.toXdr("base64");
  if (canonical !== preimageXdr) fail("decode", "non-canonical encoding");

  let body: xdr.HashIdPreimageSorobanAuthorization | xdr.HashIdPreimageSorobanAuthorizationWithAddress;
  let arm: GuardedAuthEntry["arm"];
  switch (preimage.type) {
    case "envelopeTypeSorobanAuthorization":
      body = preimage.sorobanAuthorization;
      arm = "sorobanAuthorization";
      break;
    case "envelopeTypeSorobanAuthorizationWithAddress": {
      body = preimage.sorobanAuthorizationWithAddress;
      arm = "sorobanAuthorizationWithAddress";
      const bound = preimage.sorobanAuthorizationWithAddress.address;
      if (bound.type !== "scAddressTypeAccount" || addressOf(bound, "address") !== expect.owner) fail("address", "the authorization is bound to another address");
      break;
    }
    default:
      return fail("preimage_type", `${preimage.type} is not a Soroban authorization`);
  }

  if (Buffer.from(body.networkId.toBytes()).toString("hex") !== TESTNET_ID_HEX) fail("network", "network is not Stellar testnet");
  if (body.signatureExpirationLedger > expect.maxLedger) {
    fail("expiration", `expires at ledger ${body.signatureExpirationLedger}, after ${expect.maxLedger}`);
  }

  const inv = body.invocation;
  if (inv.function.type !== "sorobanAuthorizedFunctionTypeContractFn") fail("function_type", "not a contract call");
  const call = (inv.function as xdr.SorobanAuthorizedFunctionContractFn).contractFn;
  if (addressOf(call.contractAddress, "contract") !== expect.asset) fail("contract", "contract is not the offer's asset");
  let fnName: string;
  try {
    fnName = call.functionName.toStringStrict();
  } catch {
    return fail("function_name", "unreadable function name");
  }
  if (fnName !== "transfer") fail("function_name", `function is ${JSON.stringify(fnName)}, not "transfer"`);

  const args = call.args;
  if (args.length !== 3) fail("args", `transfer has ${args.length} arguments`);
  const [from, to, amount] = args as [xdr.ScVal, xdr.ScVal, xdr.ScVal];
  if (from.type !== "scvAddress" || from.address.type !== "scAddressTypeAccount" || addressOf(from.address, "from") !== expect.owner) {
    fail("from", "transfer is not from the owner");
  }
  if (to.type !== "scvAddress" || addressOf(to.address, "to") !== expect.payTo) fail("to", "transfer is not to the offer's payee");
  if (i128Of(amount) !== BigInt(expect.amount)) fail("amount", "transfer amount differs from the offer");
  if (inv.subInvocations.length !== 0) fail("sub_invocations", "the authorization covers further calls");

  const bytes = Buffer.from(preimageXdr, "base64");
  const digest = hash(bytes);
  return {
    preimageXdr,
    hash: digest,
    hashHex: Buffer.from(digest).toString("hex"),
    arm,
    signatureExpirationLedger: body.signatureExpirationLedger,
    nonce: body.nonce,
  };
}
