import { BASE_SEPOLIA } from "@pera/core/constants";
import { custom, decodeFunctionData, encodeAbiParameters, encodeErrorResult, HttpRequestError, parseAbi, toFunctionSelector, type Hex } from "viem";
import { toAccount } from "viem/accounts";
import { describe, expect, it, vi } from "vitest";
import { plainBurn } from "../fixtures/load";
import { createBaseMinter, MESSAGE_TRANSMITTER_V2_ABI } from "./evm";

// pino writes straight to fd 1, so capture what the minter hands its logger instead.
const logged = vi.hoisted(() => [] as { level: string; obj: Record<string, unknown>; msg: string }[]);
vi.mock("@pera/core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@pera/core")>();
  const at = (level: string) => (obj: Record<string, unknown>, msg: string) => void logged.push({ level, obj, msg });
  return { ...actual, childLogger: () => ({ debug: at("debug"), info: at("info"), warn: at("warn"), error: at("error") }) };
});

const recorded = plainBurn().response.messages[0]!;
const MESSAGE = recorded.message as Hex;
const ATTESTATION = recorded.attestation as Hex;
const NONCE = recorded.eventNonce as Hex;
const TX_HASH: Hex = `0x${"ab".repeat(32)}`;
const GAS_ADDRESS = "0x1111111111111111111111111111111111111111";

/** A gas account whose signer returns a placeholder; the mock chain never checks signatures. */
const account = toAccount({
  address: GAS_ADDRESS,
  signMessage: async () => {
    throw new Error("not used");
  },
  signTransaction: async () => "0x02f86b8301",
  signTypedData: async () => {
    throw new Error("not used");
  },
});

const rpcError = (code: number, message: string, data?: Hex) => Object.assign(new Error(message), { code, data });

const block = {
  number: "0x10",
  hash: `0x${"11".repeat(32)}`,
  parentHash: `0x${"22".repeat(32)}`,
  timestamp: "0x6000",
  baseFeePerGas: "0x3b9aca00",
  gasLimit: "0x1c9c380",
  gasUsed: "0x0",
  transactions: [],
  miner: `0x${"00".repeat(20)}`,
  difficulty: "0x0",
  extraData: "0x",
  logsBloom: `0x${"00".repeat(256)}`,
  nonce: "0x0000000000000000",
  receiptsRoot: `0x${"00".repeat(32)}`,
  sha3Uncles: `0x${"00".repeat(32)}`,
  size: "0x0",
  stateRoot: `0x${"00".repeat(32)}`,
  totalDifficulty: "0x0",
  transactionsRoot: `0x${"00".repeat(32)}`,
  uncles: [],
};

/** A receiveMessage transaction the node holds without a receipt. */
const pooledTx = {
  hash: TX_HASH,
  from: GAS_ADDRESS,
  to: BASE_SEPOLIA.messageTransmitterV2,
  nonce: "0x7",
  gas: "0x30d40",
  maxFeePerGas: "0x77359400",
  maxPriorityFeePerGas: "0x3b9aca00",
  value: "0x0",
  input: "0x57ecfd28",
  type: "0x2",
  chainId: "0x14a34",
  accessList: [],
  blockHash: null,
  blockNumber: null,
  transactionIndex: null,
  v: "0x0",
  yParity: "0x0",
  r: `0x${"01".repeat(32)}`,
  s: `0x${"02".repeat(32)}`,
};

/**
 * Minimal Base Sepolia JSON-RPC: MessageTransmitterV2 calls are decoded and answered from `state`.
 * pool: the node holds the sent transaction (without a receipt when receipt is "never"); poolDown:
 * that lookup fails.
 */
function mockChain(state: { used?: boolean; revertReason?: string; receipt?: "success" | "reverted" | "never"; down?: boolean; pool?: boolean; poolDown?: boolean }) {
  const calls: Array<{ method: string; params: unknown }> = [];
  const request = async ({ method, params }: { method: string; params?: unknown }): Promise<unknown> => {
    calls.push({ method, params });
    if (state.down) throw new Error("socket hang up");
    switch (method) {
      case "eth_chainId":
        return "0x14a34";
      case "eth_call": {
        const [{ to, data }] = params as [{ to: string; data: Hex }];
        expect(to.toLowerCase()).toBe(BASE_SEPOLIA.messageTransmitterV2.toLowerCase());
        const call = decodeFunctionData({ abi: MESSAGE_TRANSMITTER_V2_ABI, data });
        if (call.functionName === "usedNonces") return encodeAbiParameters([{ type: "uint256" }], [state.used ? 1n : 0n]);
        if (state.revertReason) {
          const revert = encodeErrorResult({ abi: parseAbi(["error Error(string)"]), errorName: "Error", args: [state.revertReason] });
          throw rpcError(3, `execution reverted: ${state.revertReason}`, revert);
        }
        return encodeAbiParameters([{ type: "bool" }], [true]);
      }
      case "eth_fillTransaction":
        throw rpcError(-32601, "method not found");
      case "eth_getTransactionCount":
        return "0x7";
      case "eth_getBlockByNumber":
        return block;
      case "eth_maxPriorityFeePerGas":
        return "0x3b9aca00";
      case "eth_estimateGas":
        return "0x30d40";
      case "eth_sendRawTransaction":
        return TX_HASH;
      case "eth_blockNumber":
        return "0x20";
      case "eth_getTransactionByHash":
        if (state.poolDown) throw rpcError(-32603, "header not found");
        return state.pool ? pooledTx : null;
      case "eth_getTransactionReceipt":
        if (state.receipt === "never") return null;
        return {
          transactionHash: TX_HASH,
          status: state.receipt === "reverted" ? "0x0" : "0x1",
          blockNumber: "0x11",
          blockHash: `0x${"33".repeat(32)}`,
          cumulativeGasUsed: "0x1",
          gasUsed: "0x1",
          effectiveGasPrice: "0x1",
          logs: [],
          logsBloom: `0x${"00".repeat(256)}`,
          from: GAS_ADDRESS,
          to: BASE_SEPOLIA.messageTransmitterV2,
          contractAddress: null,
          transactionIndex: "0x0",
          type: "0x2",
        };
      case "eth_getBalance":
        return "0xde0b6b3a7640000";
      default:
        throw rpcError(-32601, `unexpected ${method}`);
    }
  };
  const minter = createBaseMinter({
    account,
    rpcUrl: "https://sepolia.base.org",
    transport: custom({ request }, { retryCount: 0 }),
    pollingIntervalMs: 5,
    receiptTimeoutMs: 100,
  });
  const methods = () => calls.map((c) => c.method);
  return { minter, calls, methods };
}

describe("MESSAGE_TRANSMITTER_V2_ABI", () => {
  it("has the selectors of MessageTransmitterV2", () => {
    expect(toFunctionSelector(MESSAGE_TRANSMITTER_V2_ABI[0])).toBe("0x57ecfd28"); // receiveMessage(bytes,bytes)
    expect(toFunctionSelector(MESSAGE_TRANSMITTER_V2_ABI[1])).toBe("0xfeb61724"); // usedNonces(bytes32)
  });
});

describe("createBaseMinter", () => {
  it("exposes the gas account address", () => {
    expect(mockChain({}).minter.address).toBe(GAS_ADDRESS);
  });

  it("reads usedNonces", async () => {
    expect(await mockChain({ used: true }).minter.isNonceUsed(NONCE)).toBe(true);
    const fresh = mockChain({ used: false });
    expect(await fresh.minter.isNonceUsed(NONCE)).toBe(false);
    const call = fresh.calls.find((c) => c.method === "eth_call")!;
    const [{ data }] = call.params as [{ data: Hex }];
    expect(decodeFunctionData({ abi: MESSAGE_TRANSMITTER_V2_ABI, data }).args).toEqual([NONCE]);
    await expect(fresh.minter.isNonceUsed("0x1234")).rejects.toMatchObject({ code: "invalid_bytes32" });
  });

  it("simulates, sends and waits for the receiveMessage receipt", async () => {
    const chain = mockChain({ receipt: "success" });
    expect(await chain.minter.receiveMessage(MESSAGE, ATTESTATION)).toEqual({ txHash: TX_HASH, status: "success" });
    expect(chain.methods()[0]).toBe("eth_call");
    expect(chain.methods()).toContain("eth_sendRawTransaction");
    const sim = chain.calls[0]!.params as [{ data: Hex }];
    expect(decodeFunctionData({ abi: MESSAGE_TRANSMITTER_V2_ABI, data: sim[0].data }).args).toEqual([MESSAGE, ATTESTATION]);
  });

  it("reports reverted and pending receipts", async () => {
    expect((await mockChain({ receipt: "reverted" }).minter.receiveMessage(MESSAGE, ATTESTATION)).status).toBe("reverted");
    expect(await mockChain({ receipt: "never" }).minter.receiveMessage(MESSAGE, ATTESTATION)).toEqual({ txHash: TX_HASH, status: "pending" });
  });

  it("hands onBroadcast the hash right after the send and waits for the receipt only once it is done", async () => {
    const chain = mockChain({ receipt: "never" });
    const recorded: Hex[] = [];
    const seen: string[][] = [];
    const result = await chain.minter.receiveMessage(MESSAGE, ATTESTATION, async (txHash) => {
      seen.push(chain.methods());
      await new Promise((r) => setTimeout(r, 20));
      seen.push(chain.methods());
      recorded.push(txHash);
    });
    // The receipt never arrived, and the hash was recorded all the same.
    expect(result).toEqual({ txHash: TX_HASH, status: "pending" });
    expect(recorded).toEqual([TX_HASH]);
    expect(seen[0]!.at(-1)).toBe("eth_sendRawTransaction");
    // Nothing was read while the hook ran; the receipt wait came after it.
    expect(seen[1]).toEqual(seen[0]);
    expect(chain.methods().length).toBeGreaterThan(seen[1]!.length);
  });

  it("logs an onBroadcast that throws by its short message only and still returns the mint", async () => {
    logged.length = 0;
    // viem's full message for this error lists the URL, which may carry an API key.
    const failure = new HttpRequestError({ url: "https://rpc.example/v2/rpc-api-key", details: "connection refused" });
    expect(failure.message).toContain("rpc-api-key");
    const sync = mockChain({ receipt: "success" });
    expect(
      await sync.minter.receiveMessage(MESSAGE, ATTESTATION, () => {
        throw failure;
      }),
    ).toEqual({ txHash: TX_HASH, status: "success" });
    const rejecting = mockChain({ receipt: "never" });
    expect(await rejecting.minter.receiveMessage(MESSAGE, ATTESTATION, async () => Promise.reject(new Error("database is down")))).toEqual({
      txHash: TX_HASH,
      status: "pending",
    });
    expect(logged.filter((l) => l.level === "warn" && l.msg === "onBroadcast failed; the mint was sent").map((l) => l.obj)).toEqual([
      { txHash: TX_HASH, nonce: NONCE, err: "HTTP request failed." },
      { txHash: TX_HASH, nonce: NONCE, err: "database is down" },
    ]);
    const all = JSON.stringify(logged);
    expect(all).not.toContain("rpc-api-key");
    expect(all).not.toContain("sepolia.base.org");
  });

  it("runs onBroadcast under the gas account's send lock: the next send waits for it", async () => {
    const chain = mockChain({ receipt: "success" });
    const count = (method: string) => chain.methods().filter((m) => m === method).length;
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let entered = false;
    const first = chain.minter.receiveMessage(MESSAGE, ATTESTATION, async () => {
      entered = true;
      await held;
    });
    const second = chain.minter.receiveMessage(MESSAGE, ATTESTATION);
    const deadline = Date.now() + 2_000;
    while (!entered && Date.now() < deadline) await new Promise((r) => setTimeout(r, 2));
    expect(entered).toBe(true);
    await new Promise((r) => setTimeout(r, 20));
    // The second call has not even simulated while the first one's hook runs.
    expect([count("eth_call"), count("eth_sendRawTransaction")]).toEqual([1, 1]);
    release();
    expect(await first).toEqual({ txHash: TX_HASH, status: "success" });
    expect(await second).toEqual({ txHash: TX_HASH, status: "success" });
    expect([count("eth_call"), count("eth_sendRawTransaction")]).toEqual([2, 2]);
  });

  it("reads where a sent transaction stands: receipt first, then the node's pool", async () => {
    expect(await mockChain({ receipt: "success" }).minter.transactionStatus(TX_HASH)).toBe("success");
    expect(await mockChain({ receipt: "reverted" }).minter.transactionStatus(TX_HASH)).toBe("reverted");
    const pooled = mockChain({ receipt: "never", pool: true });
    expect(await pooled.minter.transactionStatus(TX_HASH)).toBe("pending");
    expect(pooled.methods()).toEqual(["eth_getTransactionReceipt", "eth_getTransactionByHash"]);
    expect(pooled.calls[0]!.params).toEqual([TX_HASH]);
    // Neither a receipt nor the transaction: it left the pool without landing.
    expect(await mockChain({ receipt: "never" }).minter.transactionStatus(TX_HASH)).toBe("unknown");
  });

  it("maps a status read that fails to base_rpc_error", async () => {
    await expect(mockChain({ down: true }).minter.transactionStatus(TX_HASH)).rejects.toMatchObject({
      code: "base_rpc_error",
      message: expect.stringContaining("receipt read failed"),
    });
    await expect(mockChain({ receipt: "never", poolDown: true }).minter.transactionStatus(TX_HASH)).rejects.toMatchObject({
      code: "base_rpc_error",
      message: expect.stringContaining("transaction read failed"),
    });
  });

  it("does not send when the nonce is already used", async () => {
    const chain = mockChain({ revertReason: "Nonce already used" });
    await expect(chain.minter.receiveMessage(MESSAGE, ATTESTATION)).rejects.toMatchObject({ code: "cctp_nonce_used", details: { nonce: NONCE } });
    expect(chain.methods()).not.toContain("eth_sendRawTransaction");
  });

  it("does not send when the simulation reverts for another reason", async () => {
    const chain = mockChain({ revertReason: "Invalid signature: not attester" });
    await expect(chain.minter.receiveMessage(MESSAGE, ATTESTATION)).rejects.toMatchObject({
      code: "mint_reverted",
      details: { reason: "Invalid signature: not attester" },
    });
    expect(chain.methods()).not.toContain("eth_sendRawTransaction");
  });

  it("rejects malformed or foreign messages before any RPC call", async () => {
    const chain = mockChain({});
    // Same message with destinationDomain (bytes 8-12) rewritten to 0 (Ethereum Sepolia).
    const foreign = `${MESSAGE.slice(0, 2 + 16)}00000000${MESSAGE.slice(2 + 24)}` as Hex;
    await expect(chain.minter.receiveMessage(foreign, ATTESTATION)).rejects.toMatchObject({ code: "cctp_wrong_destination" });
    await expect(chain.minter.receiveMessage(MESSAGE, "0x1234")).rejects.toMatchObject({ code: "cctp_attestation_malformed" });
    await expect(chain.minter.receiveMessage("0xzz" as Hex, ATTESTATION)).rejects.toMatchObject({ code: "cctp_message_malformed" });
    await expect(chain.minter.receiveMessage("0x00" as Hex, ATTESTATION)).rejects.toMatchObject({ code: "cctp_message_malformed" });
    expect(chain.calls).toEqual([]);
  });

  it("reads the gas balance and maps RPC failures", async () => {
    expect(await mockChain({}).minter.gasBalance()).toBe(10n ** 18n);
    const down = mockChain({ down: true });
    await expect(down.minter.gasBalance()).rejects.toMatchObject({ code: "base_rpc_error" });
    await expect(down.minter.isNonceUsed(NONCE)).rejects.toMatchObject({ code: "base_rpc_error" });
    await expect(down.minter.receiveMessage(MESSAGE, ATTESTATION)).rejects.toMatchObject({ code: "base_rpc_error" });
  });

  it("requires an http(s) RPC URL", () => {
    expect(() => createBaseMinter({ account, rpcUrl: "sepolia.base.org" })).toThrow(expect.objectContaining({ code: "invalid_rpc_url" }));
  });
});
