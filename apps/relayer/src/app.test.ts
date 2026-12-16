import { randomBytes } from "node:crypto";
import { BASE_SEPOLIA } from "@pera/core/constants";
import { evmAddressToBytes32Hex } from "@pera/cctp";
import { createApprovedOnlyTransfer, getBridgeTransfer, markTransferBurned, type Db } from "@pera/db";
import { openTestDb, seedOperation, seedUser, TEST_DB_TIMEOUT_MS } from "@pera/db/testing";
import { custom, recoverTransactionAddress, type Hex, type TransactionSerialized } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { plainBurn } from "@pera/cctp/fixtures";
import { startRelayer } from "./app";
import { parseRelayerEnv } from "./env";
import type { RelayerLog } from "./relayer";

/** A throwaway key used only by these tests; it never held funds. */
const KEY: Hex = `0x${"5d".repeat(32)}`;
const GAS_ACCOUNT = privateKeyToAccount(KEY).address.toLowerCase();
const MINT_TX: Hex = `0x${"cd".repeat(32)}`;
const RECIPIENT = "0x18762f1cb5871147ab83598956f695fa5dc4d03d";
const IRIS = "https://iris.test";

let db: Db;
beforeAll(async () => {
  db = await openTestDb();
}, TEST_DB_TIMEOUT_MS);
afterAll(async () => db?.close());
beforeEach(async () => {
  await db.exec("delete from bridge_transfers");
});

const env = () =>
  parseRelayerEnv({ DATABASE_URL: "postgres://pera_relayer:pw@db.internal/pera", RELAYER_EVM_PRIVATE_KEY: KEY, IRIS_URL: IRIS, BASE_SEPOLIA_RPC_URL: "https://base-sepolia.example/v2/rpc-api-key" });

async function seedBurned() {
  const { user } = await seedUser(db);
  const op = await seedOperation(db, { userId: user.id, tool: "bridge", request: { amount: "0.3" }, status: "submitted" });
  const burnTx = randomBytes(32).toString("hex");
  await createApprovedOnlyTransfer(db, { userId: user.id, operationId: op.id, amount: "3000000", approveTx: randomBytes(32).toString("hex") });
  await markTransferBurned(db, { userId: user.id, operationId: op.id, burnTx, mintRecipient: evmAddressToBytes32Hex(RECIPIENT), destDomain: 6 });
  return { userId: user.id, operationId: op.id, burnTx };
}

/** Iris over fetch: the recorded attestation of the testnet burn af92872d for any burn hash. */
function irisFetch() {
  const urls: string[] = [];
  const fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    urls.push(url);
    if (!url.startsWith(`${IRIS}/v2/messages/27?transactionHash=`)) return new Response("{}", { status: 404 });
    const body = plainBurn().response;
    // Iris has not seen this mint yet: the relayer sends it.
    body.messages[0]!.destinationMintTxHash = undefined;
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof globalThis.fetch;
  return { fetch, urls };
}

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

/** Minimal Base Sepolia JSON-RPC: usedNonces is 0 until the mint is sent, then 1. */
function baseRpc() {
  const sentRaw: Hex[] = [];
  const request = async ({ method, params }: { method: string; params?: unknown }): Promise<unknown> => {
    switch (method) {
      case "eth_chainId":
        return "0x14a34";
      case "eth_call": {
        const [{ to, data }] = params as [{ to: string; data: Hex }];
        expect(to.toLowerCase()).toBe(BASE_SEPOLIA.messageTransmitterV2.toLowerCase());
        // usedNonces(bytes32) → uint256; receiveMessage simulation → bool true.
        if (data.startsWith("0xfeb61724")) return `0x${(sentRaw.length > 0 ? 1n : 0n).toString(16).padStart(64, "0")}`;
        return `0x${"1".padStart(64, "0")}`;
      }
      case "eth_fillTransaction":
        throw Object.assign(new Error("method not found"), { code: -32601 });
      case "eth_getTransactionCount":
        return "0x0";
      case "eth_getBlockByNumber":
        return block;
      case "eth_maxPriorityFeePerGas":
        return "0x3b9aca00";
      case "eth_estimateGas":
        return "0x30d40";
      case "eth_sendRawTransaction":
        sentRaw.push((params as [Hex])[0]);
        return MINT_TX;
      case "eth_blockNumber":
        return "0x20";
      case "eth_getTransactionByHash":
        return null;
      case "eth_getTransactionReceipt":
        return {
          transactionHash: MINT_TX,
          status: "0x1",
          blockNumber: "0x11",
          blockHash: `0x${"33".repeat(32)}`,
          cumulativeGasUsed: "0x1",
          gasUsed: "0x1",
          effectiveGasPrice: "0x1",
          logs: [],
          logsBloom: `0x${"00".repeat(256)}`,
          from: GAS_ACCOUNT,
          to: BASE_SEPOLIA.messageTransmitterV2,
          contractAddress: null,
          transactionIndex: "0x0",
          type: "0x2",
        };
      case "eth_getBalance":
        return "0xde0b6b3a7640000";
      default:
        throw Object.assign(new Error(`unexpected ${method}`), { code: -32601 });
    }
  };
  return { transport: custom({ request }, { retryCount: 0 }), sentRaw };
}

function recordingLog() {
  const lines: { level: string; obj: object; msg: string }[] = [];
  const at = (level: string) => (obj: object, msg: string) => void lines.push({ level, obj, msg });
  const log: RelayerLog = { debug: at("debug"), info: at("info"), warn: at("warn"), error: at("error") };
  return { lines, log };
}

describe("startRelayer", () => {
  it("mints with the gas account built from RELAYER_EVM_PRIVATE_KEY and never logs the key or the URLs", async () => {
    const s = await seedBurned();
    const iris = irisFetch();
    const rpc = baseRpc();
    const { lines, log } = recordingLog();
    const running = await startRelayer({ env: env(), log, db, transport: rpc.transport, fetch: iris.fetch, autoStart: false });
    expect(running.gasAccount).toBe(GAS_ACCOUNT);
    expect(running.relayer.running).toBe(false);

    expect(await running.relayer.tick()).toMatchObject({ burned: 1, tried: 1, minted: 1, errors: 0 });
    // The real minter hands the hash over at the broadcast, and the relayer records it on the row.
    expect(await getBridgeTransfer(db, s.userId, s.operationId)).toMatchObject({ status: "minted", mintTx: MINT_TX, mintTxsSent: [MINT_TX] });
    expect(iris.urls).toEqual([`${IRIS}/v2/messages/27?transactionHash=${s.burnTx}`]);
    // The mint was signed by the relayer's gas account, locally.
    expect(rpc.sentRaw).toHaveLength(1);
    expect((await recoverTransactionAddress({ serializedTransaction: rpc.sentRaw[0]! as TransactionSerialized })).toLowerCase()).toBe(GAS_ACCOUNT);

    await running.close();
    // The database was passed in, so it stays open.
    expect(await getBridgeTransfer(db, s.userId, s.operationId)).not.toBeNull();

    expect(lines.find((l) => l.msg === "relayer starting")?.obj).toEqual({ gasAccount: GAS_ACCOUNT, pollMs: 5000, iris: "iris.test", baseRpc: "base-sepolia.example" });
    expect(lines.at(-1)?.msg).toBe("relayer stopped");
    const logged = JSON.stringify(lines);
    expect(logged).not.toContain(KEY.slice(2));
    expect(logged).not.toContain("rpc-api-key");
    expect(logged).not.toContain("pera_relayer:pw");
  });

  it("starts the loop by default and stops it on close", async () => {
    const s = await seedBurned();
    const rpc = baseRpc();
    const { log } = recordingLog();
    const running = await startRelayer({ env: env(), log, db, transport: rpc.transport, fetch: irisFetch().fetch });
    expect(running.relayer.running).toBe(true);
    const deadline = Date.now() + 5_000;
    while ((await getBridgeTransfer(db, s.userId, s.operationId))?.status !== "minted") {
      if (Date.now() > deadline) throw new Error("not minted in time");
      await new Promise((r) => setTimeout(r, 10));
    }
    await running.close();
    expect(running.relayer.running).toBe(false);
  });
});
