import { getConfirmedBridgeDestination, getPendingBridgeDestination } from "@pera/db";
import { TEST_DB_TIMEOUT_MS } from "@pera/db/testing";
import { isPeraMessage } from "@pera/policy";
import { sep53HashHex } from "@pera/stellar/pure";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadPolicy } from "../services/loaders";
import { buildTestContext, TEST_NOW, type TestContext, type TestOwner } from "../testing";
import { bridgeDestinationMessage, registerBridgeDestinationRoutes } from "./bridge-destination";
import { bearer, errorOf, newPrivyUser, routeHarness, type RouteHarness } from "./test-support";

let tc: TestContext;
let h: RouteHarness;

beforeAll(async () => {
  tc = await buildTestContext();
  h = await routeHarness(tc, [registerBridgeDestinationRoutes]);
}, TEST_DB_TIMEOUT_MS);

afterAll(async () => {
  await h?.app.close();
  await tc?.close();
});

const EVM = "0x1111111111111111111111111111111111111111";
const register = (token: string, payload: unknown) => h.app.inject({ method: "POST", url: "/v1/bridge-destination", headers: bearer(token), payload: payload as object });
const confirm = (token: string, payload: unknown) =>
  h.app.inject({ method: "POST", url: "/v1/bridge-destination/confirm", headers: bearer(token), payload: payload as object });

async function challenge(owner: TestOwner, address = EVM): Promise<{ message: string; hashHex: string; evmAddress: string }> {
  const res = await register(owner.identityToken, { address });
  expect(res.statusCode).toBe(200);
  return res.json();
}

describe("authentication and wallet", () => {
  it("needs a signed-in owner with a wallet", async () => {
    expect((await h.app.inject({ method: "POST", url: "/v1/bridge-destination", payload: { address: EVM } })).statusCode).toBe(401);
    const u = newPrivyUser(tc);
    for (const res of [await register(u.identityToken, { address: EVM }), await confirm(u.identityToken, { address: EVM, signature: "00" })]) {
      expect(res.statusCode).toBe(409);
      expect(errorOf(res).code).toBe("wallet_missing");
    }
  });
});

describe("POST /v1/bridge-destination", () => {
  it("issues a pera: message naming the action, both addresses, the network, a nonce and the time", async () => {
    const owner = await tc.createOwner();
    const { message, hashHex, evmAddress } = await challenge(owner);
    expect(evmAddress).toBe(EVM);
    expect(isPeraMessage(message)).toBe(true);
    const lines = message.split("\n");
    expect(lines[0]).toBe("pera:bridge-destination");
    expect(lines).toContain(`Stellar account: ${owner.wallet.address}`);
    expect(lines).toContain(`EVM address: ${EVM}`);
    expect(lines).toContain("Network: Base Sepolia (CCTP domain 6)");
    expect(lines).toContain(`Issued at: ${new Date(TEST_NOW).toISOString()}`);
    expect(lines.find((l) => l.startsWith("Nonce: "))).toMatch(/^Nonce: [0-9a-f]{32}$/);
    expect(hashHex).toBe(sep53HashHex(message));
    expect((await getPendingBridgeDestination(tc.db, owner.userId, EVM))?.message).toBe(message);
  });

  it("lower-cases the address and uses a fresh nonce each time", async () => {
    const owner = await tc.createOwner();
    const first = await challenge(owner, "0xAbCdEf0123456789aBcDeF0123456789AbCdEf01");
    const second = await challenge(owner, "0xAbCdEf0123456789aBcDeF0123456789AbCdEf01");
    expect(first.evmAddress).toBe("0xabcdef0123456789abcdef0123456789abcdef01");
    expect(first.message).toContain("EVM address: 0xabcdef0123456789abcdef0123456789abcdef01");
    expect(first.message).not.toBe(second.message);
  });

  it("refuses malformed addresses and the zero address", async () => {
    const owner = await tc.createOwner();
    for (const address of ["0x1234", `0x${"0".repeat(40)}`, `0x${"z".repeat(40)}`, "1111111111111111111111111111111111111111", 42, null]) {
      const res = await register(owner.identityToken, { address });
      expect(res.statusCode, String(address)).toBe(400);
      expect(errorOf(res).code).toBe("invalid_request");
    }
    expect((await register(owner.identityToken, { address: EVM, chain: "base" })).statusCode).toBe(400);
  });
});

describe("POST /v1/bridge-destination/confirm", () => {
  it("confirms with the owner's SEP-53 signature and makes it the policy's bridge destination", async () => {
    const owner = await tc.createOwner();
    const { hashHex } = await challenge(owner);
    const signature = owner.sign(hashHex);
    const res = await confirm(owner.identityToken, { address: EVM, signature });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ evmAddress: EVM, confirmedAt: new Date(TEST_NOW).toISOString() });
    const stored = await getConfirmedBridgeDestination(tc.db, owner.userId);
    expect(stored?.signature).toBe(Buffer.from(signature, "hex").toString("base64"));
    expect((await loadPolicy(tc.ctx, owner.userId)).bridgeDestination).toBe(EVM);
  });

  it("refuses a wrong signature and keeps the registration pending", async () => {
    const owner = await tc.createOwner();
    const { message } = await challenge(owner);
    const other = await tc.createOwner();
    const hash = sep53HashHex(message);
    const flipped = `${hash[0] === "0" ? "1" : "0"}${hash.slice(1)}`;
    for (const signature of [owner.sign(sep53HashHex(`${message}x`)), owner.sign(flipped), other.sign(hash), "zz"]) {
      const res = await confirm(owner.identityToken, { address: EVM, signature });
      expect(res.statusCode).toBe(400);
      expect(errorOf(res).code).toBe("bad_signature");
    }
    expect(await getPendingBridgeDestination(tc.db, owner.userId, EVM)).not.toBeNull();
    expect(await getConfirmedBridgeDestination(tc.db, owner.userId)).toBeNull();
  });

  it("accepts only the newest message for an address", async () => {
    const owner = await tc.createOwner();
    const older = await challenge(owner);
    const newer = await challenge(owner);
    expect(errorOf(await confirm(owner.identityToken, { address: EVM, signature: owner.sign(older.hashHex) })).code).toBe("bad_signature");
    expect((await confirm(owner.identityToken, { address: EVM, signature: owner.sign(newer.hashHex) })).statusCode).toBe(200);
  });

  it("answers 404 without a pending registration, including after it was confirmed", async () => {
    const owner = await tc.createOwner();
    const none = await confirm(owner.identityToken, { address: EVM, signature: "00".repeat(64) });
    expect(none.statusCode).toBe(404);
    expect(errorOf(none).code).toBe("bridge_destination_not_found");

    const { hashHex } = await challenge(owner);
    expect((await confirm(owner.identityToken, { address: EVM, signature: owner.sign(hashHex) })).statusCode).toBe(200);
    const twice = await confirm(owner.identityToken, { address: EVM, signature: owner.sign(hashHex) });
    expect(twice.statusCode).toBe(404);
  });

  it("does not let another user confirm a registration", async () => {
    const owner = await tc.createOwner();
    const intruder = await tc.createOwner();
    const { hashHex } = await challenge(owner);
    const res = await confirm(intruder.identityToken, { address: EVM, signature: owner.sign(hashHex) });
    expect(res.statusCode).toBe(404);
    expect(await getConfirmedBridgeDestination(tc.db, owner.userId)).toBeNull();
  });

  it("validates the body", async () => {
    const owner = await tc.createOwner();
    for (const payload of [{ address: EVM }, { signature: "00" }, { address: "0x12", signature: "00" }, { address: EVM, signature: "", extra: 1 }]) {
      expect((await confirm(owner.identityToken, payload)).statusCode, JSON.stringify(payload)).toBe(400);
    }
  });
});

describe("bridgeDestinationMessage", () => {
  it("is deterministic for its inputs", () => {
    const p = { owner: "GABC", evmAddress: EVM, nonce: "00".repeat(16), issuedAt: new Date(TEST_NOW) };
    expect(bridgeDestinationMessage(p)).toBe(
      [
        "pera:bridge-destination",
        "Register this EVM address as the only destination for USDC bridged out of my pera wallet.",
        "Stellar account: GABC",
        `EVM address: ${EVM}`,
        "Network: Base Sepolia (CCTP domain 6)",
        `Nonce: ${"00".repeat(16)}`,
        `Issued at: ${new Date(TEST_NOW).toISOString()}`,
      ].join("\n"),
    );
  });
});
