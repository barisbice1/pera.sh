import { BASE_SEPOLIA } from "@pera/core/constants";
import { forwardedBurn, plainBurn } from "@pera/cctp/fixtures";
import {
  createApprovedOnlyTransfer,
  getBridgeTransfer,
  markTransferBurned,
  markTransferFailed,
  markTransferNotified,
  recordTransferAttempt,
  type Db,
} from "@pera/db";
import { openTestDb, seedOperation, seedUser, TEST_DB_TIMEOUT_MS } from "@pera/db/testing";
import { custom, decodeFunctionData, HttpRequestError, type Hex } from "viem";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { EXIT, main, parseArgs, UsageError } from "./bridge-resume";
import { receiveMessageCall } from "./lib/bridge/burn";
import { MESSAGE_TRANSMITTER_V2_ABI } from "@pera/cctp";

// Iris answers are the recorded sandbox responses in @pera/cctp/fixtures (real burns on Stellar
// testnet); Base Sepolia is a fake JSON-RPC that answers eth_chainId and usedNonces only.
const BURN = "af92872ddea9825007807b3efe0fd8d222b633b5a629d81a62f6fab49bf20b5a";
const RECIPIENT = "0x18762f1cb5871147ab83598956f695fa5dc4d03d";
const RECORDED = plainBurn().response.messages[0]!;

function capture() {
  const lines: string[] = [];
  return { lines, out: (l: string) => lines.push(l), err: (l: string) => lines.push(`[err] ${l}`), text: () => lines.join("\n") };
}

type IrisReply = { status: number; body?: unknown };

/** Iris messages endpoint: the reply for domain 27 and BURN; anything else is a test failure. */
function irisFetch(reply: IrisReply) {
  const urls: string[] = [];
  const fetchFn = (async (input: string | URL | Request) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    urls.push(url.href);
    expect(url.pathname).toBe("/v2/messages/27");
    expect(url.searchParams.get("transactionHash")).toBe(BURN);
    return new Response(reply.body === undefined ? "" : JSON.stringify(reply.body), { status: reply.status, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  return { fetch: fetchFn, urls };
}

/** Read-only Base Sepolia: chain id and usedNonces; every other method fails the test. */
function baseRpc(o: { chainId?: string; used?: boolean; down?: boolean } = {}) {
  const methods: string[] = [];
  const request = async ({ method, params }: { method: string; params?: unknown }): Promise<unknown> => {
    methods.push(method);
    if (o.down) throw new Error("connect ECONNREFUSED");
    if (method === "eth_chainId") return o.chainId ?? "0x14a34";
    if (method === "eth_call") {
      const [{ to, data }] = params as [{ to: string; data: Hex }];
      expect(to.toLowerCase()).toBe(BASE_SEPOLIA.messageTransmitterV2.toLowerCase());
      expect(data.startsWith("0xfeb61724")).toBe(true); // usedNonces(bytes32)
      return `0x${(o.used ? 1n : 0n).toString(16).padStart(64, "0")}`;
    }
    throw Object.assign(new Error(`unexpected ${method}`), { code: -32601 });
  };
  return { transport: custom({ request }, { retryCount: 0 }), methods };
}

const recorded = (over: Record<string, unknown> = {}): IrisReply => ({ status: 200, body: { messages: [{ ...RECORDED, ...over }] } });

async function hash(argv: string[], reply: IrisReply, rpc = baseRpc()) {
  const io = capture();
  const iris = irisFetch(reply);
  const code = await main(["--hash", BURN, ...argv], { env: {}, out: io.out, err: io.err, fetch: iris.fetch, baseTransport: rpc.transport });
  return { code, io, iris, rpc };
}

describe("parseArgs", () => {
  it("reads --hash with its checks and --requeue with --dry-run", () => {
    expect(parseArgs(["--hash", `0x${BURN.toUpperCase()}`, "--recipient", RECIPIENT.toUpperCase().replace("0X", "0x"), "--amount", "0.3", "--calldata"])).toEqual({
      command: "hash",
      burnTx: BURN,
      recipient: RECIPIENT,
      amountStroops: 3_000_000n,
      calldata: true,
    });
    expect(parseArgs(["--requeue=op-1", "--dry-run"])).toEqual({ command: "requeue", operationId: "op-1", dryRun: true });
    expect(parseArgs(["--help"])).toEqual({ command: "help" });
  });

  it.each([
    [[], "exactly one of --hash or --requeue"],
    [["--hash", BURN, "--requeue", "op"], "exactly one of --hash or --requeue"],
    [["--hash", "abc"], "64-hex"],
    [["--hash", BURN, "--recipient", "0x1234"], "EVM address"],
    [["--hash", BURN, "--amount", "-1"], "USDC amount"],
    [["--hash", BURN, "--amount", "0"], "more than 0"],
    [["--hash", BURN, "--dry-run"], "--dry-run goes with --requeue"],
    [["--requeue", "op", "--calldata"], "--calldata goes with --hash"],
    [["--requeue", "op", "--recipient", RECIPIENT], "--recipient goes with --hash"],
    [["--hash"], "--hash needs a value"],
    [["--private-key", "x"], "unknown option --private-key"],
  ])("refuses %j", (argv, message) => {
    expect(() => parseArgs(argv)).toThrow(UsageError);
    expect(() => parseArgs(argv)).toThrow(message);
  });
});

describe("receiveMessageCall", () => {
  it("encodes receiveMessage(message, attestation) to Base Sepolia's MessageTransmitterV2", () => {
    const call = receiveMessageCall(RECORDED.message as Hex, RECORDED.attestation as Hex);
    expect(call).toMatchObject({ chainId: 84532, to: BASE_SEPOLIA.messageTransmitterV2, value: "0" });
    const decoded = decodeFunctionData({ abi: MESSAGE_TRANSMITTER_V2_ABI, data: call.data });
    expect(decoded).toEqual({ functionName: "receiveMessage", args: [RECORDED.message.toLowerCase(), RECORDED.attestation.toLowerCase()] });
  });
});

describe("--hash", () => {
  it("an attested burn already received on Base Sepolia: checks pass, nothing to send (exit 0)", async () => {
    const { code, io, iris, rpc } = await hash(["--recipient", RECIPIENT, "--amount", "0.3"], recorded(), baseRpc({ used: true }));
    expect(code, io.text()).toBe(EXIT.ok);
    expect(iris.urls).toEqual([`https://iris-api-sandbox.circle.com/v2/messages/27?transactionHash=${BURN}`]);
    expect(io.text()).toContain("Iris status complete (attested)");
    expect(io.text()).toContain("domain 27 → domain 6");
    expect(io.text()).toContain(`0.3 USDC to ${RECIPIENT}`);
    expect(io.text()).toContain("checks     ok");
    expect(io.text()).toContain("received: usedNonces = 1");
    expect(io.text()).toContain(`https://sepolia.basescan.org/tx/${RECORDED.destinationMintTxHash}`);
    expect(io.text()).not.toContain("data   0x");
    // Read only: the chain id once, then usedNonces.
    expect(rpc.methods).toEqual(["eth_chainId", "eth_call"]);
  });

  it("not received yet: --calldata prints the receiveMessage call for any wallet (exit 0)", async () => {
    const { code, io } = await hash(["--recipient", RECIPIENT, "--calldata"], recorded({ destinationMintTxHash: null }));
    expect(code, io.text()).toBe(EXIT.ok);
    expect(io.text()).toContain("not received yet: usedNonces = 0");
    expect(io.text()).toContain(`to     ${BASE_SEPOLIA.messageTransmitterV2}`);
    const data = /data {3}(0x[0-9a-f]+)/.exec(io.text())?.[1] as Hex;
    expect(decodeFunctionData({ abi: MESSAGE_TRANSMITTER_V2_ABI, data }).args).toEqual([RECORDED.message.toLowerCase(), RECORDED.attestation.toLowerCase()]);
  });

  it("says when the mint recipient was not checked", async () => {
    const { code, io } = await hash([], recorded());
    expect(code).toBe(EXIT.ok);
    expect(io.text()).toContain("the mint recipient is not checked");
  });

  it.each([
    ["another recipient", ["--recipient", "0x1111111111111111111111111111111111111111"], "body.mintRecipient"],
    ["another amount", ["--recipient", RECIPIENT, "--amount", "0.4"], "body.amount"],
  ])("%s: the message is not what pera burned, no call printed and no chain read (exit 2)", async (_name, argv, field) => {
    const { code, io, rpc } = await hash([...argv, "--calldata"], recorded());
    expect(code, io.text()).toBe(EXIT.mismatch);
    expect(io.text()).toContain("checks     FAIL");
    expect(io.text()).toContain(field);
    expect(io.text()).not.toContain("receiveMessage call");
    expect(rpc.methods).toEqual([]);
  });

  it("a burn pera would not make (hook data, a fee): FAIL even without --recipient (exit 2)", async () => {
    const body = { messages: forwardedBurn().response.messages };
    const { code, io } = await hash([], { status: 200, body });
    expect(code, io.text()).toBe(EXIT.mismatch);
    expect(io.text()).toContain("body.hookData");
  });

  it("Iris has not seen the burn (404) or has not attested it: try later (exit 3)", async () => {
    const missing = await hash([], { status: 404, body: { code: 404, message: "Message not found" } });
    expect(missing.code).toBe(EXIT.notAttested);
    expect(missing.io.text()).toContain("Iris has not seen this burn yet");

    const pending = await hash(["--calldata"], recorded({ status: "pending_confirmations", attestation: "PENDING", destinationMintTxHash: null }));
    expect(pending.code).toBe(EXIT.notAttested);
    expect(pending.io.text()).toContain("Iris status pending_confirmations");
    expect(pending.io.text()).not.toContain("receiveMessage call");
    expect(pending.rpc.methods).toEqual([]);
  });

  it("Iris down: inconclusive (exit 1)", async () => {
    const { code, io } = await hash([], { status: 503 });
    expect(code).toBe(EXIT.usage);
    expect(io.text()).toContain("Iris could not be read: iris_http_error");
  });

  it("an RPC that is not Base Sepolia, or none: inconclusive, the call still printed with a warning (exit 1)", async () => {
    const wrong = await hash(["--calldata"], recorded(), baseRpc({ chainId: "0x1" }));
    expect(wrong.code).toBe(EXIT.usage);
    expect(wrong.io.text()).toContain("answers chain id 1, not Base Sepolia (84532)");
    expect(wrong.io.text()).toContain("receiveMessage call");
    expect(wrong.io.text()).toContain("Nonce already used");
    expect(wrong.rpc.methods).toEqual(["eth_chainId"]);

    const down = await hash([], recorded(), baseRpc({ down: true }));
    expect(down.code).toBe(EXIT.usage);
    expect(down.io.text()).toContain("usedNonces not read: Base Sepolia RPC:");
  });

  it.each([
    ["the chain id", "eth_chainId", "Base Sepolia RPC: HTTP request failed."],
    ["usedNonces", "eth_call", "usedNonces: HTTP request failed."],
  ])("an RPC error on %s never prints the RPC URL, whose path may hold an API key (exit 1)", async (_name, failing, said) => {
    // viem's full message names the URL (it hides only user:pass and ?token=) and the request body.
    const key = "rpc-key-3f9a1c0b7d2e4f60";
    const url = `https://base-sepolia.example/v2/${key}`;
    const methods: string[] = [];
    const request = async ({ method, params }: { method: string; params?: unknown }): Promise<unknown> => {
      methods.push(method);
      if (method === failing) throw new HttpRequestError({ url, status: 401, body: { method, params }, details: `Unauthorized: ${url}` });
      return "0x14a34";
    };
    const { code, io } = await hash(["--calldata"], recorded(), { transport: custom({ request }, { retryCount: 0 }), methods });
    expect(code, io.text()).toBe(EXIT.usage);
    expect(io.text()).toContain(`usedNonces not read: ${said}`);
    expect(methods).toEqual(failing === "eth_call" ? ["eth_chainId", "eth_call"] : ["eth_chainId"]);
    for (const line of io.lines) expect(line).not.toContain(key);
  });
});

describe("--requeue", () => {
  let db: Db;
  const RECIPIENT32 = `0x${"0".repeat(24)}${RECIPIENT.slice(2)}`;

  beforeAll(async () => {
    db = await openTestDb();
  }, TEST_DB_TIMEOUT_MS);
  afterAll(async () => db?.close());

  /** A transfer the relayer gave up on and the API announced, as on a real deployment. */
  async function failedTransfer(o: { destDomain?: number; status?: "failed" | "burned" } = {}) {
    const { user } = await seedUser(db);
    const op = await seedOperation(db, { userId: user.id, tool: "bridge", request: { amount: "0.3" } });
    const ids = { userId: user.id, operationId: op.id };
    await createApprovedOnlyTransfer(db, { ...ids, amount: 3_000_000n, approveTx: "a".repeat(64) });
    await markTransferBurned(db, { ...ids, burnTx: BURN, mintRecipient: RECIPIENT32, destDomain: o.destDomain ?? 6 });
    await recordTransferAttempt(db, { ...ids, error: "Iris has not seen the burn yet" });
    if (o.status !== "burned") {
      await markTransferFailed(db, { ...ids, error: "gave up after 60 attempts: Iris has not seen the burn yet" });
      await markTransferNotified(db, ids);
    }
    return ids;
  }

  const run = async (argv: string[], env: Record<string, string> = {}) => {
    const io = capture();
    const code = await main(argv, { env, db, out: io.out, err: io.err });
    return { code, io };
  };

  it("puts a failed transfer back to burned: attempts 0, notified_at cleared, the old error kept (exit 0)", async () => {
    const ids = await failedTransfer();
    const { code, io } = await run(["--requeue", ids.operationId]);
    expect(code, io.text()).toBe(EXIT.ok);
    const row = await getBridgeTransfer(db, ids.userId, ids.operationId);
    expect(row).toMatchObject({ status: "burned", attempts: 0, notifiedAt: null, burnTx: BURN, mintRecipient: RECIPIENT32 });
    expect(row?.lastError).toMatch(/^requeued by bridge-resume at .+; it had failed with: gave up after 60 attempts/);
    expect(io.text()).toContain(`bridge transfer ${ids.operationId}: failed, 0.3 USDC, burn ${BURN}, 1 attempt(s)`);
    expect(io.text()).toContain("put back: status burned, attempts 0");
  });

  it("--dry-run changes nothing", async () => {
    const ids = await failedTransfer();
    const before = await getBridgeTransfer(db, ids.userId, ids.operationId);
    const { code, io } = await run(["--requeue", ids.operationId, "--dry-run"]);
    expect(code).toBe(EXIT.ok);
    expect(io.text()).toContain("dry run: would set status burned");
    expect(await getBridgeTransfer(db, ids.userId, ids.operationId)).toEqual(before);
  });

  it("refuses a transfer still with the relayer, one to another domain, and an unknown id (exit 2)", async () => {
    const burned = await failedTransfer({ status: "burned" });
    const r1 = await run(["--requeue", burned.operationId]);
    expect(r1.code).toBe(EXIT.refused);
    expect(r1.io.text()).toContain("refused: the transfer is burned");

    const elsewhere = await failedTransfer({ destDomain: 3 });
    const r2 = await run(["--requeue", elsewhere.operationId]);
    expect(r2.code).toBe(EXIT.refused);
    expect(r2.io.text()).toContain("goes to domain 3");
    expect(await getBridgeTransfer(db, elsewhere.userId, elsewhere.operationId)).toMatchObject({ status: "failed" });

    const r3 = await run(["--requeue", "no-such-operation"]);
    expect(r3.code).toBe(EXIT.refused);
    expect(r3.io.text()).toContain("no bridge transfer for operation no-such-operation");
  });

  it("needs DATABASE_URL when no database is given (exit 1)", async () => {
    const io = capture();
    expect(await main(["--requeue", "op"], { env: {}, out: io.out, err: io.err })).toBe(EXIT.usage);
    expect(io.text()).toContain("DATABASE_URL is required");
  });
});
