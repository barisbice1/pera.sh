import { Address, nativeToScVal, StrKey, xdr } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import { scValToJson } from "./index";
import { ALICE, contract, muxed, OWNER, sym, u32 } from "./test-helpers";

const entry = (key: xdr.ScVal, val: xdr.ScVal) => new xdr.ScMapEntry({ key, val });

describe("scValToJson", () => {
  it("keeps 32-bit integers as numbers and writes wider ones as decimal strings", () => {
    expect(scValToJson(xdr.ScVal.scvU32(4294967295))).toBe(4294967295);
    expect(scValToJson(xdr.ScVal.scvI32(-5))).toBe(-5);
    expect(scValToJson(xdr.ScVal.scvU64(18446744073709551615n))).toBe("18446744073709551615");
    expect(scValToJson(xdr.ScVal.scvI64(-9223372036854775808n))).toBe("-9223372036854775808");
    expect(scValToJson(xdr.ScVal.scvTimepoint(1700000000n))).toBe("1700000000");
    expect(scValToJson(xdr.ScVal.scvDuration(60n))).toBe("60");
    expect(scValToJson(nativeToScVal(2n ** 128n - 1n, { type: "u128" }))).toBe((2n ** 128n - 1n).toString());
    expect(scValToJson(nativeToScVal(-(2n ** 127n), { type: "i128" }))).toBe((-(2n ** 127n)).toString());
    expect(scValToJson(nativeToScVal(2n ** 256n - 1n, { type: "u256" }))).toBe((2n ** 256n - 1n).toString());
    expect(scValToJson(nativeToScVal(-(2n ** 255n), { type: "i256" }))).toBe((-(2n ** 255n)).toString());
  });

  it("converts booleans, void, bytes, strings and symbols", () => {
    expect(scValToJson(xdr.ScVal.scvBool(true))).toBe(true);
    expect(scValToJson(xdr.ScVal.scvVoid())).toBeNull();
    expect(scValToJson(xdr.ScVal.scvBytes(new Uint8Array([0, 1, 254, 255])))).toBe("0x0001feff");
    expect(scValToJson(xdr.ScVal.scvString("héllo"))).toBe("héllo");
    // Not UTF-8: kept as bytes rather than replaced characters.
    expect(scValToJson(xdr.ScVal.scvString(new Uint8Array([0x66, 0xff, 0xfe])))).toBe("0x66fffe");
    expect(scValToJson(sym("transfer"))).toBe("transfer");
  });

  it("writes addresses as strkeys and resolves muxed accounts to their base", () => {
    const pool = StrKey.encodeLiquidityPool(new Uint8Array(32).fill(4));
    const balance = StrKey.encodeClaimableBalance(new Uint8Array(33).fill(0).fill(5, 1));
    expect(scValToJson(new Address(OWNER).toScVal())).toBe(OWNER);
    expect(scValToJson(new Address(contract(3)).toScVal())).toBe(contract(3));
    expect(scValToJson(new Address(muxed(ALICE, "12")).toScVal())).toBe(ALICE);
    expect(scValToJson(new Address(pool).toScVal())).toBe(pool);
    expect(scValToJson(new Address(balance).toScVal())).toBe(balance);
  });

  it("writes vectors as arrays and string-keyed maps as objects", () => {
    expect(scValToJson(xdr.ScVal.scvVec([u32(1), sym("a"), xdr.ScVal.scvVec([])]))).toEqual([1, "a", []]);
    expect(scValToJson(xdr.ScVal.scvVec(null))).toEqual([]);
    expect(scValToJson(xdr.ScVal.scvMap([entry(sym("amount"), nativeToScVal(5n, { type: "i128" })), entry(xdr.ScVal.scvString("to"), new Address(ALICE).toScVal())]))).toEqual({
      amount: "5",
      to: ALICE,
    });
    expect(scValToJson(xdr.ScVal.scvMap(null))).toEqual({});
  });

  it("writes maps with other or repeated keys as [key, value] pairs", () => {
    expect(scValToJson(xdr.ScVal.scvMap([entry(u32(1), sym("one")), entry(sym("b"), u32(2))]))).toEqual([
      [1, "one"],
      ["b", 2],
    ]);
    expect(scValToJson(xdr.ScVal.scvMap([entry(sym("a"), u32(1)), entry(xdr.ScVal.scvString("a"), u32(2))]))).toEqual([
      ["a", 1],
      ["a", 2],
    ]);
  });

  it("keeps a __proto__ key as an own property", () => {
    const json = scValToJson(xdr.ScVal.scvMap([entry(sym("__proto__"), u32(1))])) as Record<string, unknown>;
    expect(Object.hasOwn(json, "__proto__")).toBe(true);
    expect(Object.getOwnPropertyDescriptor(json, "__proto__")?.value).toBe(1);
    expect(Object.getPrototypeOf(json)).toBe(Object.prototype);
  });

  it("tags host-internal values", () => {
    expect(scValToJson(xdr.ScVal.scvLedgerKeyContractInstance())).toBe("ledger_key_contract_instance");
    expect(scValToJson(xdr.ScVal.scvLedgerKeyNonce(new xdr.ScNonceKey({ nonce: 5n })))).toBe("ledger_key_nonce:5");
    expect(scValToJson(xdr.ScVal.scvExecutableTag("wasm-v1"))).toBe("executable_tag:wasm-v1");
    expect(scValToJson(xdr.ScVal.scvError(xdr.ScError.sceContract(10)))).toBe("error:sceContract:10");
    expect(scValToJson(xdr.ScVal.scvError(xdr.ScError.sceAuth(xdr.ScErrorCode.scecInvalidAction)))).toBe("error:sceAuth:scecInvalidAction");
  });
});
