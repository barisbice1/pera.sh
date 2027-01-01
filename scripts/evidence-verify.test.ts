/**
 * Evidence verifier (plan 10). Every Horizon, Iris and JSON-RPC response below is hand-written. The
 * Horizon records follow one public testnet transaction (af92872d…, a CCTP deposit_for_burn) read
 * by hand once while writing these tests; the Iris answers follow Circle's v2 messages API as
 * @pera/cctp types it, and the RPC answers the Ethereum JSON-RPC shapes. Nothing here reaches the
 * network: fetch and the viem transport are fakes that refuse anything not listed.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { createServer as createTcpServer, type AddressInfo, type Server as TcpServer, type Socket } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { irisMessagesUrl, MESSAGE_TRANSMITTER_V2_ABI } from "@pera/cctp";
import { BASE_SEPOLIA, CCTP, HORIZON_URL, USDC } from "@pera/core/constants";
import { baseTxUrl, stellarTxUrl } from "@pera/core/explorer";
import type { Tool } from "@pera/core/types";
import { buildGrantRules, grantRulesHash, PolicySchema, type GrantRules } from "@pera/policy";
import { basePolicyInput, contractId, gAddress } from "@pera/policy/testing";
import { GRANT_DATA_NAME, sep53Hash } from "@pera/stellar/pure";
import { Account, Address, Keypair, nativeToScVal, Networks, Operation, StrKey, TimeoutInfinite, TransactionBuilder, xdr, type Transaction } from "@stellar/stellar-sdk";
import { concat, custom, encodeAbiParameters, encodeEventTopics, encodeFunctionData, erc20Abi, numberToHex, pad, type Hex, type Transport } from "viem";
import { afterEach, describe, expect, it } from "vitest";
import { baseSepoliaRpcUrl, DEFAULT_BASE_SEPOLIA_RPC_URL, parseArgs, runCli, summarize, type CliDeps } from "./evidence-verify";
import {
  checkRetired,
  coverage,
  COVERAGE_ITEMS,
  createFileStore,
  createMemoryStore,
  deviationsOf,
  mdText,
  mdUrl,
  parseManifest,
  renderEvidenceMarkdown,
  tcpConnect,
  verifyEvidence,
  type CheckResult,
  type EvidenceManifest,
  type EvidenceReport,
  type TcpConnect,
  type TxResult,
  npmRegistryUrl,
} from "./lib/evidence";
import { mdCode, mdLink, mdRelLink } from "./lib/evidence/text";

// Fixture objects stay loosely typed: the failure cases mutate any field of them.
type Loose = { [key: string]: any };

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
/** Starting tsx and loading the workspace packages can take many seconds on a busy machine. */
const CLI_TIMEOUT_MS = 120_000;

// ---------------------------------------------------------------------------
// Parties, hashes, rules
// ---------------------------------------------------------------------------

const OWNER_KP = Keypair.random();
const OWNER = OWNER_KP.publicKey();
const STRANGER = gAddress(3);
const PAYEE = gAddress(2);
const FACILITATOR = gAddress(9);
const DEMO = contractId(10);
const OTHER_CONTRACT = contractId(11);
const ROUTER = contractId(20);
const PAIR = contractId(22);
const TOKEN = contractId(23);
const TMM = CCTP.tokenMessengerMinter;
const EVM = `0x${"ab".repeat(20)}`;
const OTHER_EVM = `0x${"cd".repeat(20)}`;
const ZERO_EVM = `0x${"00".repeat(20)}` as Hex;
const RELAYER = `0x${"ee".repeat(20)}`;
const TRANSMITTER = BASE_SEPOLIA.messageTransmitterV2.toLowerCase();
/** Base Sepolia TokenMessengerV2, the header recipient of every burn message to domain 6. */
const TOKEN_MESSENGER_V2 = "0x8fe6b999dc680ccfdd5bf7eb0974218be2542daa";

const hex32 = (byte: number): string => byte.toString(16).padStart(2, "0").repeat(32);
/** A transaction hash (a Uint8Array in stellar-sdk 17) as Horizon writes it. */
const hexOf = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");

/**
 * A testnet envelope for a hand-written transaction. Horizon serves the envelope a transaction's hash
 * is computed from, and the verifier ties a stored file to its name through it, so every fake
 * transaction's hash is its envelope's. `n` keeps the hashes apart; nothing is signed.
 */
function envelope(source: string, n: number): { hash: string; xdr: string; tx: Transaction } {
  const tx = new TransactionBuilder(new Account(source, String(4_294_967_296 + n)), { fee: "100", networkPassphrase: Networks.TESTNET })
    .addOperation(Operation.bumpSequence({ bumpTo: "0" }))
    .setTimeout(TimeoutInfinite)
    .build();
  return { hash: hexOf(tx.hash()), xdr: tx.toEnvelope().toXDR("base64"), tx };
}
const ENVELOPES = {
  trustline: envelope(OWNER, 1),
  grant: envelope(OWNER, 2),
  write: envelope(OWNER, 3),
  swap: envelope(OWNER, 4),
  burn: envelope(OWNER, 5),
  // x402: the facilitator submits the payment.
  pay: envelope(FACILITATOR, 6),
};
const TX = Object.fromEntries(Object.entries(ENVELOPES).map(([k, e]) => [k, e.hash])) as { [K in keyof typeof ENVELOPES]: string };
const ENVELOPE_XDR = new Map<string, string>(Object.values(ENVELOPES).map((e) => [e.hash, e.xdr]));
const MINT = `0x${hex32(7)}`;
const BRIDGE_OP = "5d0c8a3e-6f1b-4c2a-9e7d-2b4f6a8c0e11";
const RULES_URL = `https://api.pera.example/v1/public/grants/${"9".repeat(64)}`;
const VIDEO = "https://www.youtube.com/watch?v=pera0demo01";
const NPM = "https://www.npmjs.com/package/pera-mcp";
const NPM_REGISTRY = "https://registry.npmjs.org/pera-mcp/latest";
const HOSTS = ["perastellar.xyz", "api.perastellar.xyz"];
const oembed = (url: string): string => `https://www.youtube.com/oembed?format=json&url=${encodeURIComponent(url)}`;
/** A pattern for exactly this text. */
const exactly = (text: string): RegExp => new RegExp(`^${text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`);

const RLO = String.fromCodePoint(0x202e);
const ZWSP = String.fromCodePoint(0x200b);
const LRI = String.fromCodePoint(0x2066);
const ESC = String.fromCodePoint(0x1b);
const NEL = String.fromCodePoint(0x85);
const LS = String.fromCodePoint(0x2028);

const EXPIRES = "2026-12-21T09:00:00.000Z";
function grantRules(over: { wallet?: string; autoTools?: Tool[] } = {}): GrantRules {
  const policy = PolicySchema.parse({ ...basePolicyInput(), ...(over.autoTools ? { autoTools: over.autoTools } : {}) });
  return buildGrantRules({
    policy,
    wallet: over.wallet ?? OWNER,
    signerId: "kq_evidence_test",
    agentTokenHashes: ["a".repeat(64)],
    createdAt: new Date("2026-12-14T09:00:00.000Z"),
    expiresAt: new Date(EXPIRES),
  });
}
const RULES = grantRules();
const RULES_HASH = grantRulesHash(RULES);
const b64 = (hex: string): string => Buffer.from(hex, "hex").toString("base64");

/** The dashboard's registration text (apps/api bridgeDestinationMessage), signed with SEP-53. */
function registration(o: { firstLine?: string; account?: string; evm?: string; extra?: string; signer?: Keypair } = {}): Loose {
  const message = [
    o.firstLine ?? "pera:bridge-destination",
    "Register this EVM address as the only destination for USDC bridged out of my pera wallet.",
    `Stellar account: ${o.account ?? OWNER}`,
    `EVM address: ${o.evm ?? EVM}`,
    "Network: Base Sepolia (CCTP domain 6)",
    "Nonce: 3f9a1c",
    "Issued at: 2026-12-14T08:00:00.000Z",
    ...(o.extra ? [o.extra] : []),
  ].join("\n");
  const signature = Buffer.from((o.signer ?? OWNER_KP).sign(Buffer.from(sep53Hash(message)))).toString("base64");
  return { message, signature };
}

// ---------------------------------------------------------------------------
// Horizon (hand-written records)
// ---------------------------------------------------------------------------

const sc = {
  address: (a: string): xdr.ScVal => new Address(a).toScVal(),
  sym: (s: string): xdr.ScVal => xdr.ScVal.scvSymbol(s),
  i128: (n: bigint): xdr.ScVal => nativeToScVal(n, { type: "i128" }),
  u32: (n: number): xdr.ScVal => xdr.ScVal.scvU32(n),
  u64: (n: bigint): xdr.ScVal => nativeToScVal(n, { type: "u64" }),
  bytes32: (hex: string): xdr.ScVal => xdr.ScVal.scvBytes(Buffer.from(hex.replace(/^0x/, "").padStart(64, "0"), "hex")),
  vec: (items: xdr.ScVal[]): xdr.ScVal => xdr.ScVal.scvVec(items),
};
// Horizon names each invoke parameter's ScVal type next to its base64 XDR.
const PARAM_TYPE: Record<string, string> = { scvAddress: "Address", scvSymbol: "Sym", scvI128: "I128", scvU32: "U32", scvU64: "U64", scvBytes: "Bytes", scvVec: "Vec" };
const param = (v: xdr.ScVal): Loose => ({ value: v.toXdr("base64"), type: PARAM_TYPE[v.type] ?? v.type });

function invokeOp(contract: string, fn: string, args: xdr.ScVal[], changes: Loose[] = []): Loose {
  return {
    type: "invoke_host_function",
    type_i: 24,
    function: "HostFunctionTypeHostFunctionTypeInvokeContract",
    parameters: [param(sc.address(contract)), param(sc.sym(fn)), ...args.map(param)],
    address: "",
    salt: "",
    asset_balance_changes: changes,
  };
}

const usdcChange = (type: "transfer" | "burn", from: string, to: string | null, amount: string): Loose => ({
  asset_type: "credit_alphanum4",
  asset_code: "USDC",
  asset_issuer: USDC.issuer,
  type,
  from,
  ...(to ? { to } : {}),
  amount,
});

const usdcEffect = (type: string, party: Loose, amount: string): Loose => ({ type, ...party, asset_type: "credit_alphanum4", asset_code: "USDC", asset_issuer: USDC.issuer, amount });

const burnOp = (o: { domain?: number; recipient?: string } = {}): Loose =>
  invokeOp(
    TMM,
    "deposit_for_burn",
    [sc.address(OWNER), sc.i128(10_000_000n), sc.u32(o.domain ?? 6), sc.bytes32(o.recipient ?? EVM), sc.address(USDC.sac), sc.bytes32("00"), sc.i128(0n), sc.u32(2000)],
    [usdcChange("transfer", OWNER, TMM, "1.0000000"), usdcChange("burn", TMM, null, "1.0000000")],
  );

interface FakeTx {
  hash: string;
  ledger: number;
  created_at: string;
  successful: boolean;
  source_account: string;
  operations: Loose[];
  effects: Loose[];
  /** The envelope `hash` is computed from; a fee bump's when `feeBump` is set. */
  envelope_xdr: string;
  /** A fee bump: Horizon serves it under either hash, with the one asked for (`hash`) in its answer. */
  feeBump?: { outer: string; inner: string };
}

const closedAt = (day: number, hour: number): string => `2026-12-${String(day).padStart(2, "0")}T${String(hour).padStart(2, "0")}:00:00Z`;

function stellarTxs(): Map<string, FakeTx | null> {
  const tx = (hash: string, ledger: number, hour: number, source: string, operations: Loose[], effects: Loose[]): FakeTx => ({
    hash,
    ledger,
    created_at: closedAt(14, hour),
    successful: true,
    source_account: source,
    operations,
    effects,
    envelope_xdr: ENVELOPE_XDR.get(hash)!,
  });
  const usdc = { asset_type: "credit_alphanum4", asset_code: "USDC", asset_issuer: USDC.issuer };
  const txs = [
    tx(TX.trustline, 1000, 8, OWNER, [{ type: "change_trust", type_i: 6, ...usdc, limit: "922337203685.4775807", trustee: USDC.issuer, trustor: OWNER }], [
      { type: "trustline_created", type_i: 20, account: OWNER, ...usdc, limit: "922337203685.4775807" },
    ]),
    tx(TX.grant, 1100, 9, OWNER, [{ type: "manage_data", type_i: 10, name: GRANT_DATA_NAME, value: b64(RULES_HASH) }], [
      { type: "data_created", type_i: 40, account: OWNER, name: GRANT_DATA_NAME, value: b64(RULES_HASH) },
    ]),
    tx(TX.write, 1200, 10, OWNER, [invokeOp(DEMO, "set_value", [sc.u32(7)])], []),
    tx(
      TX.swap,
      1300,
      11,
      OWNER,
      [
        invokeOp(
          ROUTER,
          "swap_exact_tokens_for_tokens",
          [sc.i128(10_000_000n), sc.i128(9_500_000n), sc.vec([sc.address(USDC.sac), sc.address(TOKEN)]), sc.address(OWNER), sc.u64(1_797_000_000n)],
          [usdcChange("transfer", OWNER, PAIR, "1.0000000")],
        ),
      ],
      [usdcEffect("account_debited", { account: OWNER }, "1.0000000"), usdcEffect("contract_credited", { contract: PAIR }, "1.0000000")],
    ),
    tx(TX.burn, 1400, 12, OWNER, [burnOp()], [
      usdcEffect("account_debited", { account: OWNER }, "1.0000000"),
      usdcEffect("contract_credited", { contract: TMM }, "1.0000000"),
      usdcEffect("contract_debited", { contract: TMM }, "1.0000000"),
    ]),
    // x402: the facilitator submits and pays the fee; the owner only authorizes the transfer.
    tx(TX.pay, 1500, 13, FACILITATOR, [invokeOp(USDC.sac, "transfer", [sc.address(OWNER), sc.address(PAYEE), sc.i128(100_000n)], [usdcChange("transfer", OWNER, PAYEE, "0.0100000")])], [
      usdcEffect("account_debited", { account: OWNER }, "0.0100000"),
      usdcEffect("account_credited", { account: PAYEE }, "0.0100000"),
    ]),
  ];
  return new Map(txs.map((t) => [t.hash, t]));
}

function horizonTx(t: FakeTx): Loose {
  const self = `${HORIZON_URL}/transactions/${t.hash}`;
  return {
    _links: {
      self: { href: self },
      account: { href: `${HORIZON_URL}/accounts/${t.source_account}` },
      ledger: { href: `${HORIZON_URL}/ledgers/${t.ledger}` },
      operations: { href: `${self}/operations{?cursor,limit,order}`, templated: true },
      effects: { href: `${self}/effects{?cursor,limit,order}`, templated: true },
    },
    id: t.hash,
    paging_token: String(t.ledger * 4096),
    successful: t.successful,
    hash: t.hash,
    ledger: t.ledger,
    created_at: t.created_at,
    source_account: t.source_account,
    source_account_sequence: "4294967297",
    fee_account: t.source_account,
    fee_charged: "100",
    max_fee: "1000",
    operation_count: t.operations.length,
    envelope_xdr: t.envelope_xdr,
    result_xdr: "AAAAAA==",
    memo_type: "none",
    signatures: ["c2lnbmF0dXJl"],
    // Horizon names both transactions of a fee bump.
    ...(t.feeBump ? { fee_bump_transaction: { hash: t.feeBump.outer, signatures: [] }, inner_transaction: { hash: t.feeBump.inner, max_fee: "100", signatures: [] } } : {}),
  };
}

const opRecord = (t: FakeTx, i: number, op: Loose): Loose => ({
  _links: { transaction: { href: `${HORIZON_URL}/transactions/${t.hash}` } },
  id: String(t.ledger * 4096 + i + 1),
  paging_token: String(t.ledger * 4096 + i + 1),
  transaction_successful: t.successful,
  source_account: t.source_account,
  created_at: t.created_at,
  transaction_hash: t.hash,
  ...op,
});

const effectRecord = (t: FakeTx, i: number, e: Loose): Loose => ({
  _links: { operation: { href: `${HORIZON_URL}/operations/${t.ledger * 4096 + 1}` } },
  id: `${t.ledger * 4096 + 1}-${i + 1}`,
  paging_token: `${t.ledger * 4096 + 1}-${i + 1}`,
  created_at: t.created_at,
  ...e,
});

/** Horizon pages of 200 records; `next` is always linked, so a short page ends the list. */
function horizonPages(self: string, records: Loose[]): [string, Loose][] {
  const out: [string, Loose][] = [];
  let url = `${self}?limit=200`;
  for (let i = 0; ; i += 200) {
    const chunk = records.slice(i, i + 200);
    const next = `${self}?cursor=${i + 200}&limit=200&order=asc`;
    out.push([url, { _links: { self: { href: url }, next: { href: next }, prev: { href: `${self}?cursor=${i}&limit=200&order=desc` } }, _embedded: { records: chunk } }]);
    if (chunk.length < 200) return out;
    url = next;
  }
}

const HORIZON_404 = { type: "https://stellar.org/horizon-errors/not_found", title: "Resource Missing", status: 404 };
const horizonRoot = (latest: number, elder: number): Loose => ({
  _links: { self: { href: `${HORIZON_URL}/` } },
  history_latest_ledger: latest,
  history_elder_ledger: elder,
  core_latest_ledger: latest,
});
const ledgerRecord = (sequence: number, closed: string): Loose => ({ _links: { self: { href: `${HORIZON_URL}/ledgers/${sequence}` } }, id: hex32(0xee), sequence, closed_at: closed });

// ---------------------------------------------------------------------------
// Iris and Base Sepolia (hand-written)
// ---------------------------------------------------------------------------

const word = {
  contract: (c: string): Hex => `0x${Buffer.from(StrKey.decodeContract(c)).toString("hex")}`,
  account: (g: string): Hex => `0x${Buffer.from(StrKey.decodeEd25519PublicKey(g)).toString("hex")}`,
  evm: (a: string): Hex => pad(a as Hex, { size: 32 }),
};
const u32 = (n: number): Hex => numberToHex(n, { size: 4 });
const u256 = (n: bigint): Hex => numberToHex(n, { size: 32 });

/** A CCTP V2 burn message as Iris attests it: MessageV2 header, then the BurnMessageV2 body, big-endian. */
function cctpMessage(o: { mintRecipient?: string; sender?: string } = {}): Hex {
  return concat([
    u32(1),
    u32(27),
    u32(6),
    `0x${"5a".repeat(32)}`,
    word.contract(TMM),
    word.evm(TOKEN_MESSENGER_V2),
    `0x${"00".repeat(32)}`,
    u32(2000),
    u32(2000),
    u32(1),
    word.contract(USDC.sac),
    word.evm(o.mintRecipient ?? EVM),
    u256(1_000_000n),
    word.account(o.sender ?? OWNER),
    u256(0n),
    u256(0n),
    u256(0n),
  ]).toLowerCase() as Hex;
}
const MESSAGE = cctpMessage();
const ATTESTATION = `0x${"a1".repeat(65)}${"b2".repeat(65)}` as Hex;

function irisBody(message: Hex, o: { status?: string; mint?: string | null; twice?: boolean } = {}): Loose {
  const status = o.status ?? "complete";
  const m: Loose = {
    attestation: status === "complete" ? ATTESTATION : "PENDING",
    message: status === "complete" ? message : "0x",
    eventNonce: `0x${"5a".repeat(32)}`,
    cctpVersion: 2,
    status,
    decodedMessage: {
      sourceDomain: "27",
      destinationDomain: "6",
      minFinalityThreshold: "2000",
      finalityThresholdExecuted: "2000",
      decodedMessageBody: { burnToken: word.contract(USDC.sac), mintRecipient: EVM, amount: "1000000", messageSender: word.account(OWNER), maxFee: "0", feeExecuted: "0" },
    },
    delayReason: null,
  };
  if (o.mint !== null) m.destinationMintTxHash = o.mint ?? MINT;
  return { messages: o.twice ? [m, { ...m, eventNonce: `0x${"5b".repeat(32)}` }] : [m] };
}

const BLOCK_NUMBER = "0x1e8480";
const BLOCK_HASH = `0x${"bc".repeat(32)}`;

const transferLog = (from: Hex, to: string, value: bigint): Loose => ({
  address: BASE_SEPOLIA.usdc.toLowerCase(),
  topics: encodeEventTopics({ abi: erc20Abi, eventName: "Transfer", args: { from, to: to as Hex } }),
  data: encodeAbiParameters([{ type: "uint256" }], [value]),
  blockHash: BLOCK_HASH,
  blockNumber: BLOCK_NUMBER,
  transactionHash: MINT,
  transactionIndex: "0x3",
  logIndex: "0x7",
  removed: false,
});

interface RpcWorld {
  chainId: string;
  receipts: Map<string, Loose | null>;
  transactions: Map<string, Loose | null>;
  blocks: Map<string, Loose | null>;
}

function baseRpc(o: { message?: Hex } = {}): RpcWorld {
  const input = encodeFunctionData({ abi: MESSAGE_TRANSMITTER_V2_ABI, functionName: "receiveMessage", args: [o.message ?? MESSAGE, ATTESTATION] });
  const common = { blockHash: BLOCK_HASH, blockNumber: BLOCK_NUMBER, from: RELAYER, to: TRANSMITTER, transactionIndex: "0x3", type: "0x2" };
  return {
    chainId: "0x14a34",
    receipts: new Map([
      [
        MINT,
        { ...common, transactionHash: MINT, status: "0x1", gasUsed: "0x2dc6c", cumulativeGasUsed: "0x5208", effectiveGasPrice: "0xf4240", contractAddress: null, logs: [transferLog(ZERO_EVM, EVM, 1_000_000n)] },
      ],
    ]),
    transactions: new Map([[MINT, { ...common, hash: MINT, input, nonce: "0x2a", gas: "0x493e0", value: "0x0", chainId: "0x14a34" }]]),
    blocks: new Map([
      [BLOCK_NUMBER, { number: BLOCK_NUMBER, hash: BLOCK_HASH, parentHash: `0x${"bd".repeat(32)}`, timestamp: numberToHex(Date.parse("2026-12-14T12:30:00Z") / 1000), transactions: [MINT] }],
    ]),
  };
}

// ---------------------------------------------------------------------------
// The world: manifest, chain state, web
// ---------------------------------------------------------------------------

type Reply = { status: number; body?: unknown } | { error: string };

interface World {
  entries: Loose[];
  domains: Loose[];
  horizon: Map<string, FakeTx | null>;
  /** Horizon's history_latest_ledger; null: its root does not answer. */
  latestLedger: number | null;
  /** Horizon's history_elder_ledger and when it closed: the start of the history it serves. */
  elder: { sequence: number; closedAt: string };
  iris: Map<string, Loose | null>;
  rpc: RpcWorld;
  /** Links, YouTube oEmbed and grant rules URLs; an entry here also overrides a host's answer for one URL. */
  web: Map<string, Reply>;
  /** A hackathon host's answer over https and plain http; the TCP connect to its ports follows from it. */
  hosts: Map<string, Reply>;
}

const stellarEntry = (id: string, mode: string, hash: string, title: string, sow: string, expect: Loose, extra: Loose = {}): Loose => ({
  type: "tx",
  id,
  mode,
  title,
  sow,
  network: "stellar:testnet",
  hash,
  explorer: stellarTxUrl(hash),
  date: "2026-12-14",
  owner: OWNER,
  expect,
  ...extra,
});

const askFields = (n: number): Loose => ({
  approval_id: `9f1e2d3c-4b5a-4c6d-8e7f-0a1b2c3d4e${String(n).padStart(2, "0")}`,
  mcp_client: { name: "claude-code", version: "2.1.0" },
  reason: "The user asked for this in the chat.",
});

function manifestEntries(): Loose[] {
  return [
    stellarEntry("trustline", "owner", TX.trustline, "USDC trustline", "Week 1", { op: "change_trust" }),
    stellarEntry("grant", "owner", TX.grant, "Grant record", "D2.9", { op: "manage_data" }, { rules_hash: RULES_HASH }),
    stellarEntry("ask-write", "ask", TX.write, "Write to the demo contract", "D2.3, O6", { op: "invoke_host_function", contract: DEMO, function: "set_value" }, { tool: "write", operation_id: "op-write-1", ...askFields(1) }),
    stellarEntry(
      "ask-swap",
      "ask",
      TX.swap,
      "Swap on Soroswap",
      "D2.4, O6",
      { op: "invoke_host_function", contract: ROUTER, function: "swap_exact_tokens_for_tokens", recipient: OWNER },
      { tool: "swap", route: "soroswap", operation_id: "op-swap-1", ...askFields(2) },
    ),
    stellarEntry(
      "ask-bridge",
      "ask",
      TX.burn,
      "Bridge burn",
      "D2.5, O6",
      { op: "invoke_host_function", contract: TMM, function: "deposit_for_burn", recipient: EVM },
      { tool: "bridge", operation_id: BRIDGE_OP, ...askFields(3), bridge: { iris: irisMessagesUrl(27, TX.burn), mint: MINT, evm_address: EVM, registration: registration() } },
    ),
    { type: "tx", id: "mint-ask", mode: "relayer", tool: "bridge", title: "Mint on Base Sepolia", sow: "D2.6", network: "base-sepolia", hash: MINT, explorer: baseTxUrl(MINT), date: "2026-12-14", operation_id: BRIDGE_OP },
    stellarEntry(
      "auto-pay",
      "auto",
      TX.pay,
      "x402 payment inside the grant",
      "D2.7, D2.11",
      { op: "invoke_host_function", contract: USDC.sac, function: "transfer", recipient: PAYEE },
      { tool: "pay", operation_id: "op-pay-1", grant_tx: TX.grant, rules_hash: RULES_HASH, expires_at: EXPIRES, grant_rules: structuredClone(RULES) },
    ),
    { type: "link", id: "video", kind: "video", title: "Demo video", sow: "D3.5", url: VIDEO },
    { type: "link", id: "npm", kind: "npm", title: "pera-mcp on npm", sow: "D2, D3.2", url: NPM },
  ];
}

function world(): World {
  return {
    entries: manifestEntries(),
    domains: HOSTS.map((host) => ({ host, sow: "D1" })),
    horizon: stellarTxs(),
    latestLedger: 2000,
    // No reset: Horizon's history starts before every transaction here.
    elder: { sequence: 3, closedAt: "2026-11-30T00:00:00Z" },
    iris: new Map([[TX.burn, irisBody(MESSAGE)]]),
    rpc: baseRpc(),
    web: new Map<string, Reply>([
      [oembed(VIDEO), { status: 200, body: { type: "video", title: "pera demo" } }],
      [NPM_REGISTRY, { status: 200, body: {} }],
    ]),
    // No DNS record left: the state the check wants.
    hosts: new Map(HOSTS.map((h): [string, Reply] => [h, { error: "ENOTFOUND" }])),
  };
}

const manifestOf = (w: World): Loose => ({ schema_version: 1, entries: w.entries, retired_domains: w.domains });

function entry(w: World, id: string): Loose {
  const e = w.entries.find((x) => x.id === id);
  if (!e) throw new Error(`no entry ${id}`);
  return e;
}

function stx(w: World, hash: string): FakeTx {
  const t = w.horizon.get(hash);
  if (!t) throw new Error(`no transaction ${hash}`);
  return t;
}

/** Points the grant at other rules: the on-chain value and both entries that name it. */
function regrant(w: World, rules: GrantRules): void {
  const h = grantRulesHash(rules);
  stx(w, TX.grant).operations[0]!.value = b64(h);
  entry(w, "grant").rules_hash = h;
  Object.assign(entry(w, "auto-pay"), { rules_hash: h, grant_rules: structuredClone(rules) });
}

// ---------------------------------------------------------------------------
// Fake network
// ---------------------------------------------------------------------------

interface Net {
  fetch: typeof fetch;
  connect: TcpConnect;
  transport: Transport;
  requests: { url: string; redirect: RequestRedirect | undefined }[];
  /** "host:port" of every TCP connect. */
  connects: string[];
  rpcCalls: string[];
  /** Requests the world does not serve; every test expects none. */
  unknown: string[];
}

const nets: Net[] = [];
afterEach(() => {
  for (const n of nets) expect(n.unknown).toEqual([]);
  nets.length = 0;
});

const networkError = (code: string): TypeError => new TypeError("fetch failed", { cause: Object.assign(new Error("connect failed"), { code }) });
/** Failures that happen before a TCP connection exists; any other answer means a server took it. */
const BEFORE_CONNECT = new Set(["ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED", "ETIMEDOUT", "UND_ERR_CONNECT_TIMEOUT"]);

function fakeNet(w: World): Net {
  const routes = new Map<string, Reply>();
  for (const [hash, t] of w.horizon) {
    const self = `${HORIZON_URL}/transactions/${hash}`;
    if (t === null) {
      routes.set(self, { status: 404, body: HORIZON_404 });
      continue;
    }
    routes.set(self, { status: 200, body: horizonTx(t) });
    for (const [url, body] of horizonPages(`${self}/operations`, t.operations.map((op, i) => opRecord(t, i, op)))) routes.set(url, { status: 200, body });
    for (const [url, body] of horizonPages(`${self}/effects`, t.effects.map((e, i) => effectRecord(t, i, e)))) routes.set(url, { status: 200, body });
  }
  routes.set(`${HORIZON_URL}/`, w.latestLedger === null ? { error: "ECONNREFUSED" } : { status: 200, body: horizonRoot(w.latestLedger, w.elder.sequence) });
  routes.set(`${HORIZON_URL}/ledgers/${w.elder.sequence}`, { status: 200, body: ledgerRecord(w.elder.sequence, w.elder.closedAt) });
  for (const [hash, body] of w.iris) routes.set(irisMessagesUrl(27, hash), body === null ? { status: 404, body: { error: "Message not found" } } : { status: 200, body });
  for (const [host, reply] of w.hosts) {
    routes.set(`https://${host}/`, reply);
    routes.set(`http://${host}/`, reply);
  }
  for (const [url, reply] of w.web) routes.set(url, reply);

  const net: Net = { requests: [], connects: [], rpcCalls: [], unknown: [], fetch: undefined as never, connect: undefined as never, transport: undefined as never };
  net.connect = async (host, port) => {
    net.connects.push(`${host}:${port}`);
    const reply = w.hosts.get(host);
    if (!reply) {
      net.unknown.push(`tcp ${host}:${port}`);
      throw Object.assign(new Error("connect failed"), { code: "ETESTUNSERVED" });
    }
    if ("error" in reply && BEFORE_CONNECT.has(reply.error)) throw Object.assign(new Error("connect failed"), { code: reply.error });
  };
  net.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    net.requests.push({ url, redirect: init?.redirect });
    const reply = routes.get(url);
    if (!reply) {
      net.unknown.push(url);
      throw networkError("ETESTUNSERVED");
    }
    // "TimeoutError" stands for AbortSignal.timeout firing; anything else is an error code.
    if ("error" in reply) throw reply.error === "TimeoutError" ? new DOMException("The operation timed out.", "TimeoutError") : networkError(reply.error);
    return new Response(JSON.stringify(reply.body ?? null), { status: reply.status, headers: { "content-type": "application/json" } });
  }) as typeof fetch;

  const rpc = w.rpc;
  net.transport = custom(
    {
      async request({ method, params }: { method: string; params?: unknown }) {
        net.rpcCalls.push(method);
        const first = String(((params ?? []) as unknown[])[0]);
        if (method === "eth_chainId") return rpc.chainId;
        if (method === "eth_getTransactionReceipt") return rpc.receipts.get(first) ?? null;
        if (method === "eth_getTransactionByHash") return rpc.transactions.get(first) ?? null;
        if (method === "eth_getBlockByNumber") return rpc.blocks.get(first) ?? null;
        net.unknown.push(`rpc ${method}`);
        throw new Error(`unexpected RPC method ${method}`);
      },
    },
    { retryCount: 0 },
  );
  nets.push(net);
  return net;
}

type MemoryStore = ReturnType<typeof createMemoryStore>;

async function verify(w: World, opts: { offline?: boolean; store?: MemoryStore } = {}) {
  const parsed = parseManifest(manifestOf(w));
  if (!parsed.ok) throw new Error(`fixture manifest invalid: ${parsed.issues.join("; ")}`);
  const net = fakeNet(w);
  const store = opts.store ?? createMemoryStore();
  const report = await verifyEvidence(parsed.manifest, { fetch: net.fetch, connect: net.connect, baseTransport: net.transport, store, offline: opts.offline, retryDelayMs: 0 });
  return { report, store, net, manifest: parsed.manifest };
}

/** "<entry id or host>.<check>" of every failed check, sorted. */
function failures(report: EvidenceReport): string[] {
  return [
    ...report.results.flatMap((r) => r.checks.filter((c) => c.status === "fail").map((c) => `${r.entry.id}.${c.name}`)),
    ...report.domains.flatMap((d) => d.checks.filter((c) => c.status === "fail").map((c) => `${d.domain.host}.${c.name}`)),
  ].sort();
}

function checkOf(report: EvidenceReport, key: string): CheckResult {
  const dot = key.lastIndexOf(".");
  const [id, name] = [key.slice(0, dot), key.slice(dot + 1)];
  const checks = report.results.find((r) => r.entry.id === id)?.checks ?? report.domains.find((d) => d.domain.host === id)?.checks ?? [];
  const c = checks.find((x) => x.name === name);
  if (!c) throw new Error(`no check ${key}`);
  return c;
}

const txResult = (report: EvidenceReport, id: string): TxResult => {
  const r = report.results.find((x) => x.entry.id === id);
  if (r?.kind !== "tx") throw new Error(`no transaction result ${id}`);
  return r;
};

const render = (manifest: EvidenceManifest, report: EvidenceReport, date = "2026-12-16"): string =>
  renderEvidenceMarkdown(manifest, report, { date, txHref: (hash) => `../evidence/tx/${hash}.json` });

// ---------------------------------------------------------------------------
// Verification
// ---------------------------------------------------------------------------

describe("verifyEvidence", () => {
  it("passes a complete manifest and keeps each transaction's JSON", async () => {
    const { report, store, net } = await verify(world());
    expect(failures(report)).toEqual([]);
    expect(report.results.filter((r) => r.kind === "tx").every((r) => r.kind === "tx" && r.source === "live" && r.stored)).toBe(true);

    expect(checkOf(report, "ask-bridge.iris").detail).toBe(`attested 27 → 6, mint recipient ${EVM}, sender the owner, mint 0x07070707… as Iris records it`);
    expect(checkOf(report, "ask-bridge.registration").status).toBe("pass");
    expect(checkOf(report, "auto-pay.grant_record").detail).toContain(`pera.grant ${RULES_HASH.slice(0, 8)}… = sha256(JCS(rules)) from the manifest's grant_rules`);
    expect(checkOf(report, "auto-pay.grant_window").detail).toBe("ledger 1500 after the grant's 1100; 2026-12-14T13:00:00Z before 2026-12-21T09:00:00.000Z");
    expect(checkOf(report, "auto-pay.owner").detail).toBe("the payment left the owner's wallet");
    expect(checkOf(report, "mint-ask.recipient").detail).toBe(`minted 1 USDC to the registered address ${EVM}`);
    expect(checkOf(report, "trustline.trustline").detail).toBe(`USDC trustline from ${USDC.issuer}, limit 922337203685.4775807`);
    expect(checkOf(report, "ask-write.explorer").detail).toBe("the Stellar testnet explorer page of this transaction");
    expect(checkOf(report, "mint-ask.explorer").detail).toBe("the Base Sepolia explorer page of this transaction");
    expect(checkOf(report, "perastellar.xyz.retired").detail).toBe("no HTTP response (ENOTFOUND); Horizon testnet answered");

    // One file per transaction: Horizon's JSON as served, the burn with Iris's answer, the mint with the RPC's.
    expect([...store.files.keys()].sort()).toEqual([...Object.values(TX), MINT].sort());
    const write = JSON.parse(store.files.get(TX.write)!) as Loose;
    expect(write.network).toBe("stellar:testnet");
    expect(write.transaction).toEqual(horizonTx(stx(world(), TX.write)));
    expect(write.operations[0].parameters[1].type).toBe("Sym");
    const burn = JSON.parse(store.files.get(TX.burn)!) as Loose;
    expect(burn.iris).toEqual({ url: irisMessagesUrl(27, TX.burn), body: irisBody(MESSAGE) });
    const mint = JSON.parse(store.files.get(MINT)!) as Loose;
    expect(Object.keys(mint)).toEqual(["network", "transaction", "receipt", "block"]);
    expect(mint.block).toEqual({ number: BLOCK_NUMBER, hash: BLOCK_HASH, timestamp: numberToHex(Date.parse("2026-12-14T12:30:00Z") / 1000) });

    // A video is checked through oEmbed; hosts are asked over https and plain http without following
    // redirects, and on ports 443 and 80 over bare TCP, twice.
    const urls = net.requests.map((r) => r.url);
    expect(urls).toContain(oembed(VIDEO));
    expect(urls).not.toContain(VIDEO);
    // npmjs.com refuses anything but a browser, so the package is asked from the registry.
    expect(urls).not.toContain(NPM);
    expect(net.requests.filter((r) => r.url === "https://perastellar.xyz/").map((r) => r.redirect)).toEqual(["manual", "manual"]);
    expect(net.requests.filter((r) => r.url === "http://perastellar.xyz/").map((r) => r.redirect)).toEqual(["manual", "manual"]);
    expect(net.connects.filter((c) => c.startsWith("perastellar.xyz:")).sort()).toEqual(["perastellar.xyz:443", "perastellar.xyz:443", "perastellar.xyz:80", "perastellar.xyz:80"]);
    expect(net.requests.find((r) => r.url === NPM_REGISTRY)?.redirect).toBe("follow");
    expect(net.rpcCalls).toEqual(["eth_chainId", "eth_getTransactionReceipt", "eth_getTransactionByHash", "eth_getBlockByNumber"]);
  });

  const FAILING: [string, (w: World) => void, string[], [string, RegExp]][] = [
    ["the explorer link names another transaction", (w) => void (entry(w, "ask-write").explorer = stellarTxUrl(hex32(99))), ["ask-write.explorer"], ["ask-write.explorer", exactly(`the explorer link is not ${stellarTxUrl(TX.write)}`)]],
    [
      "the explorer link is the public network's page of the transaction",
      (w) => void (entry(w, "ask-write").explorer = stellarTxUrl(TX.write).replace("/explorer/testnet/", "/explorer/public/")),
      ["ask-write.explorer"],
      ["ask-write.explorer", exactly(`the explorer link is not ${stellarTxUrl(TX.write)}`)],
    ],
    ["the mint's explorer link is Base mainnet's", (w) => void (entry(w, "mint-ask").explorer = `https://basescan.org/tx/${MINT}`), ["mint-ask.explorer"], ["mint-ask.explorer", exactly(`the explorer link is not ${baseTxUrl(MINT)}`)]],
    ["Horizon does not have it and nothing is stored", (w) => void w.horizon.set(TX.write, null), ["ask-write.exists"], ["ask-write.exists", /^not on Horizon \(HTTP 404\) and no stored JSON$/]],
    ["the transaction failed", (w) => void (stx(w, TX.write).successful = false), ["ask-write.successful"], ["ask-write.successful", /failed/]],
    ["the ledger closed on another day", (w) => void (entry(w, "ask-write").date = "2026-12-13"), ["ask-write.date"], ["ask-write.date", /closed 2026-12-14T10:00:00Z, the manifest says 2026-12-13/]],
    ["someone else is the source account", (w) => void (stx(w, TX.write).source_account = STRANGER), ["ask-write.owner"], ["ask-write.owner", /not the owner/]],
    [
      "nothing left the owner's wallet in a payment",
      (w) => {
        const t = stx(w, TX.pay);
        t.operations[0]!.asset_balance_changes[0].from = STRANGER;
        t.effects[0]!.account = STRANGER;
      },
      ["auto-pay.owner"],
      ["auto-pay.owner", /nothing left the owner's wallet/],
    ],
    ["the operation type differs", (w) => void (entry(w, "trustline").expect = { op: "payment" }), ["trustline.operation"], ["trustline.operation", /^no payment operation \(operations: change_trust\)$/]],
    [
      "the owner's change_trust is for another asset, with limit 0",
      (w) => void Object.assign(stx(w, TX.trustline).operations[0]!, { asset_code: "EURC", asset_issuer: STRANGER, limit: "0.0000000" }),
      ["trustline.trustline"],
      ["trustline.trustline", exactly(`no change_trust by the owner for USDC from ${USDC.issuer} (change_trust: EURC:${STRANGER} by ${OWNER})`)],
    ],
    ["the USDC trustline is removed (limit 0)", (w) => void (stx(w, TX.trustline).operations[0]!.limit = "0.0000000"), ["trustline.trustline"], ["trustline.trustline", /^the USDC trustline's limit is 0\.0000000: a limit of 0 removes it$/]],
    ["the USDC change_trust is another account's", (w) => void (stx(w, TX.trustline).operations[0]!.trustor = STRANGER), ["trustline.trustline"], ["trustline.trustline", /^no change_trust by the owner for USDC/]],
    ["another contract was called", (w) => void (entry(w, "ask-write").expect.contract = OTHER_CONTRACT), ["ask-write.contract"], ["ask-write.contract", /^no call to set_value on C\w+ \(calls: set_value on C\w+\)$/]],
    ["another function was called", (w) => void (entry(w, "ask-write").expect.function = "get_value"), ["ask-write.contract"], ["ask-write.contract", /no call to get_value/]],
    ["Horizon could not serialize a parameter", (w) => void (stx(w, TX.write).operations[0]!.parameters[2].value = "n/a"), ["ask-write.contract"], ["ask-write.contract", /\(calls: none\)/]],
    ["the recipient was not credited", (w) => void (entry(w, "auto-pay").expect.recipient = STRANGER), ["auto-pay.recipient"], ["auto-pay.recipient", /was not credited \(credited: /]],
    ["the route differs", (w) => void (entry(w, "ask-swap").route = "classic"), ["ask-swap.route"], ["ask-swap.route", /no path payment operation/]],
    [
      "the Soroswap-shaped call is on another contract than expect.contract",
      (w) => void (entry(w, "ask-swap").expect.contract = OTHER_CONTRACT),
      ["ask-swap.contract", "ask-swap.route"],
      ["ask-swap.route", exactly(`no Soroswap router or aggregator swap call on ${OTHER_CONTRACT}`)],
    ],
    ["the grant record holds another value", (w) => void (entry(w, "grant").rules_hash = "ab".repeat(32)), ["grant.grant_value"], ["grant.grant_value", /the manifest says abab/]],
    [
      "the grant transaction writes another value than rules_hash",
      (w) => void (stx(w, TX.grant).operations[0]!.value = b64("cd".repeat(32))),
      ["auto-pay.grant_record", "grant.grant_value"],
      ["auto-pay.grant_record", /^pera\.grant is cdcd\w+, the manifest's rules_hash is /],
    ],
    ["the inline rules were edited after signing", (w) => void (entry(w, "auto-pay").grant_rules.signerId = "kq_other"), ["auto-pay.grant_record"], ["auto-pay.grant_record", /^the manifest's grant_rules: sha256\(JCS\(rules\)\) is not pera\.grant$/]],
    ["the rules name another wallet", (w) => regrant(w, grantRules({ wallet: STRANGER })), ["auto-pay.grant_record"], ["auto-pay.grant_record", /the rules are for wallet G\w+, not the owner/]],
    ["the rules expire at another time", (w) => void (entry(w, "auto-pay").expires_at = "2026-12-22T09:00:00.000Z"), ["auto-pay.grant_record"], ["auto-pay.grant_record", /the rules expire 2026-12-21T09:00:00\.000Z, the manifest says 2026-12-22/]],
    ["the tool is not among autoTools", (w) => regrant(w, grantRules({ autoTools: ["write"] })), ["auto-pay.grant_record"], ["auto-pay.grant_record", /pay is not among the grant's autoTools \(write\)/]],
    ["the grant transaction failed", (w) => void (stx(w, TX.grant).successful = false), ["auto-pay.grant_record", "grant.successful"], ["auto-pay.grant_record", /^the grant transaction failed$/]],
    ["someone else signed the grant", (w) => void (stx(w, TX.grant).source_account = STRANGER), ["auto-pay.grant_record", "grant.owner"], ["auto-pay.grant_record", /grant transaction's source is G\w+, not the owner/]],
    [
      "the published rules are gone",
      (w) => {
        delete entry(w, "auto-pay").grant_rules;
        entry(w, "auto-pay").grant_rules_url = RULES_URL;
        w.web.set(RULES_URL, { status: 404 });
      },
      ["auto-pay.grant_record"],
      ["auto-pay.grant_record", /^grant_rules_url: HTTP 404$/],
    ],
    ["the grant transaction is missing", (w) => void w.horizon.set(TX.grant, null), ["auto-pay.grant_record", "grant.exists"], ["auto-pay.grant_record", new RegExp(`^grant transaction ${TX.grant}: not on Horizon`)]],
    ["the auto transaction precedes its grant", (w) => void (stx(w, TX.pay).ledger = 1050), ["auto-pay.grant_window"], ["auto-pay.grant_window", /ledger 1050 is not after the grant's ledger 1100/]],
    [
      "the auto transaction is after the expiry",
      (w) => {
        stx(w, TX.pay).created_at = "2026-12-21T10:00:00Z";
        entry(w, "auto-pay").date = "2026-12-21";
      },
      ["auto-pay.grant_window"],
      ["auto-pay.grant_window", /2026-12-21T10:00:00Z is not before the expiry 2026-12-21T09:00:00\.000Z/],
    ],
    ["the burn goes to another domain", (w) => void (stx(w, TX.burn).operations[0] = burnOp({ domain: 3 })), ["ask-bridge.burn"], ["ask-bridge.burn", /destination domain 3, not 6/]],
    ["the burn mints to another address", (w) => void (stx(w, TX.burn).operations[0] = burnOp({ recipient: OTHER_EVM })), ["ask-bridge.burn", "ask-bridge.recipient"], ["ask-bridge.burn", /mint_recipient is 0xcdcd\w+, not the registered 0xabab/]],
    ["the Iris link is for another burn", (w) => void (entry(w, "ask-bridge").bridge.iris = irisMessagesUrl(27, hex32(98))), ["ask-bridge.iris"], ["ask-bridge.iris", /not this burn's messages URL/]],
    ["Iris has no message for the burn", (w) => void w.iris.set(TX.burn, null), ["ask-bridge.iris", "mint-ask.message"], ["ask-bridge.iris", /HTTP 404/]],
    ["Iris has not attested yet", (w) => void w.iris.set(TX.burn, irisBody(MESSAGE, { status: "pending_confirmations" })), ["ask-bridge.iris", "mint-ask.message"], ["ask-bridge.iris", /status is pending_confirmations/]],
    ["Iris attested another mint recipient", (w) => void w.iris.set(TX.burn, irisBody(cctpMessage({ mintRecipient: OTHER_EVM }))), ["ask-bridge.iris", "mint-ask.message"], ["ask-bridge.iris", /body\.mintRecipient: expected 0x0+abab/]],
    ["Iris attested another sender", (w) => void w.iris.set(TX.burn, irisBody(cctpMessage({ sender: STRANGER }))), ["ask-bridge.iris", "mint-ask.message"], ["ask-bridge.iris", /body\.messageSender/]],
    ["Iris records another mint", (w) => void w.iris.set(TX.burn, irisBody(MESSAGE, { mint: `0x${hex32(97)}` })), ["ask-bridge.iris"], ["ask-bridge.iris", /Iris records the mint 0x6161\w+, the manifest says 0x0707/]],
    ["Iris lists two messages", (w) => void w.iris.set(TX.burn, irisBody(MESSAGE, { twice: true })), ["ask-bridge.iris", "mint-ask.message"], ["ask-bridge.iris", /lists 2 messages/]],
    ["the registration is not a pera: message", (w) => void (entry(w, "ask-bridge").bridge.registration = registration({ firstLine: "bridge-destination" })), ["ask-bridge.registration"], ["ask-bridge.registration", /does not start with "pera:"/]],
    ["the registration names another account", (w) => void (entry(w, "ask-bridge").bridge.registration = registration({ account: STRANGER })), ["ask-bridge.registration"], ["ask-bridge.registration", /names Stellar account G\w+, not the owner/]],
    ["the registration names another EVM address", (w) => void (entry(w, "ask-bridge").bridge.registration = registration({ evm: OTHER_EVM })), ["ask-bridge.registration"], ["ask-bridge.registration", /names EVM address 0xcdcd\w+, not 0xabab/]],
    ["another key signed the registration", (w) => void (entry(w, "ask-bridge").bridge.registration = registration({ signer: Keypair.random() })), ["ask-bridge.registration"], ["ask-bridge.registration", /not the owner's SEP-53 signature/]],
    ["the mint reverted", (w) => void (w.rpc.receipts.get(MINT)!.status = "0x0"), ["mint-ask.successful"], ["mint-ask.successful", /^receipt status reverted$/]],
    ["the block is dated otherwise", (w) => void (entry(w, "mint-ask").date = "2026-12-13"), ["mint-ask.date"], ["mint-ask.date", /the block is dated 2026-12-14, the manifest says 2026-12-13/]],
    ["the mint went to another contract", (w) => void (w.rpc.transactions.get(MINT)!.to = RELAYER), ["mint-ask.operation"], ["mint-ask.operation", /goes to 0xeeee\w+, not MessageTransmitterV2/]],
    ["the mint is not receiveMessage", (w) => void (w.rpc.transactions.get(MINT)!.input = "0xdeadbeef"), ["mint-ask.message", "mint-ask.operation"], ["mint-ask.operation", /not receiveMessage/]],
    ["the mint carried another message", (w) => void (w.rpc = baseRpc({ message: cctpMessage({ mintRecipient: OTHER_EVM }) })), ["mint-ask.message"], ["mint-ask.message", /different CCTP message/]],
    ["no USDC Transfer is in the receipt", (w) => void (w.rpc.receipts.get(MINT)!.logs = []), ["mint-ask.contract", "mint-ask.recipient"], ["mint-ask.recipient", /^no USDC was minted$/]],
    ["USDC was minted to another address", (w) => void (w.rpc.receipts.get(MINT)!.logs = [transferLog(ZERO_EVM, OTHER_EVM, 1_000_000n)]), ["mint-ask.recipient"], ["mint-ask.recipient", /minted to 0xcdcd\w+, not the registered address 0xabab/]],
    ["the RPC serves another chain", (w) => void (w.rpc.chainId = "0x1"), ["mint-ask.exists"], ["mint-ask.exists", /^the RPC serves chain 1, not Base Sepolia \(84532\)$/]],
    ["the node has no receipt", (w) => void w.rpc.receipts.set(MINT, null), ["mint-ask.exists"], ["mint-ask.exists", /^no receipt on Base Sepolia$/]],
    [
      "the RPC answers with another transaction's receipt",
      (w) => void (w.rpc.receipts.get(MINT)!.transactionHash = `0x${hex32(0x62)}`),
      ["mint-ask.exists"],
      ["mint-ask.exists", exactly("Base Sepolia RPC: the answer is not this transaction's: its receipt is for transaction 0x62626262…")],
    ],
    ["a link answers 404", (w) => void w.web.set(NPM_REGISTRY, { status: 404 }), ["npm.link"], ["npm.link", /^HTTP 404 \(npm registry\)$/]],
    ["a link keeps answering 503", (w) => void w.web.set(NPM_REGISTRY, { status: 503 }), ["npm.link"], ["npm.link", /^HTTP 503 \(npm registry\)$/]],
    ["the video is gone", (w) => void w.web.set(oembed(VIDEO), { status: 404 }), ["video.link"], ["video.link", /^HTTP 404 \(YouTube oEmbed\)$/]],
    ["a hackathon host still answers", (w) => void w.hosts.set("perastellar.xyz", { status: 200, body: "<html>" }), ["perastellar.xyz.retired"], ["perastellar.xyz.retired", /^still answers: HTTP 200$/]],
    ["a hackathon host answers 404", (w) => void w.hosts.set("api.perastellar.xyz", { status: 404 }), ["api.perastellar.xyz.retired"], ["api.perastellar.xyz.retired", /^still answers: HTTP 404$/]],
    ["a hackathon host redirects", (w) => void w.hosts.set("perastellar.xyz", { status: 302 }), ["perastellar.xyz.retired"], ["perastellar.xyz.retired", /^still answers: HTTP 302$/]],
    [
      "a hackathon host shows a certificate for another name",
      (w) => void w.hosts.set("perastellar.xyz", { error: "ERR_TLS_CERT_ALTNAME_INVALID" }),
      ["perastellar.xyz.retired"],
      ["perastellar.xyz.retired", /^still answers: something took the connection \(ERR_TLS_CERT_ALTNAME_INVALID\)$/],
    ],
    // A reset comes after a connection: something listens on the port.
    ["a hackathon host resets the connection", (w) => void w.hosts.set("api.perastellar.xyz", { error: "ECONNRESET" }), ["api.perastellar.xyz.retired"], ["api.perastellar.xyz.retired", /^still answers: port 443 accepts connections$/]],
    ["DNS cannot resolve a hackathon host for now", (w) => void w.hosts.set("perastellar.xyz", { error: "EAI_AGAIN" }), ["perastellar.xyz.retired"], ["perastellar.xyz.retired", /^cannot tell: EAI_AGAIN does not show/]],
    [
      "a hackathon host answers plain http while https is refused",
      (w) => {
        w.hosts.set("perastellar.xyz", { error: "ECONNREFUSED" });
        w.web.set("http://perastellar.xyz/", { status: 301 });
      },
      ["perastellar.xyz.retired"],
      ["perastellar.xyz.retired", /^still answers: HTTP 301 over plain http$/],
    ],
    ["a hackathon host takes the connection and stays silent", (w) => void w.hosts.set("perastellar.xyz", { error: "TimeoutError" }), ["perastellar.xyz.retired"], ["perastellar.xyz.retired", /^still answers: port 443 accepts connections$/]],
    [
      "a request to a hackathon host times out although no TCP connection is taken",
      (w) => {
        w.hosts.set("perastellar.xyz", { error: "ECONNREFUSED" });
        w.web.set("https://perastellar.xyz/", { error: "TimeoutError" });
      },
      ["perastellar.xyz.retired"],
      ["perastellar.xyz.retired", /^cannot tell: timeout does not show that nothing serves the name$/],
    ],
    [
      "the hosts are silent but so is Horizon",
      (w) => void (w.latestLedger = null),
      ["api.perastellar.xyz.retired", "perastellar.xyz.retired"],
      ["perastellar.xyz.retired", /^cannot tell: Horizon testnet did not answer either \(no HTTP response \(ECONNREFUSED\)\)$/],
    ],
  ];

  it.each(FAILING)("fails when %s", async (_name, mutate, expected, [key, detail]) => {
    const w = world();
    mutate(w);
    const { report } = await verify(w);
    expect(failures(report)).toEqual([...expected].sort());
    expect(checkOf(report, key).detail).toMatch(detail);
  });

  it("asks the npm registry for a package page, and only for that", () => {
    expect(npmRegistryUrl(NPM)).toBe(NPM_REGISTRY);
    expect(npmRegistryUrl(`${NPM}/v/0.1.0`)).toBe("https://registry.npmjs.org/pera-mcp/0.1.0");
    expect(npmRegistryUrl("https://npmjs.com/package/@pera/mcp")).toBe("https://registry.npmjs.org/@pera%2Fmcp/latest");
    expect(npmRegistryUrl("https://www.npmjs.com/~someone")).toBeNull();
    expect(npmRegistryUrl("https://example.com/package/pera-mcp")).toBeNull();
  });

  it("retries a 5xx answer once", async () => {
    const w = world();
    w.web.set(NPM_REGISTRY, { status: 503 });
    const { net } = await verify(w);
    expect(net.requests.filter((r) => r.url === NPM_REGISTRY)).toHaveLength(2);
  });

  it("counts a refused connection or a connect timeout as a retired host, on every attempt", async () => {
    const w = world();
    w.hosts.set("perastellar.xyz", { error: "ECONNREFUSED" });
    w.hosts.set("api.perastellar.xyz", { error: "UND_ERR_CONNECT_TIMEOUT" });
    const { report, net } = await verify(w);
    expect(failures(report)).toEqual([]);
    expect(checkOf(report, "perastellar.xyz.retired").detail).toBe("no HTTP response (ECONNREFUSED); Horizon testnet answered");
    expect(checkOf(report, "api.perastellar.xyz.retired").detail).toBe("no HTTP response (UND_ERR_CONNECT_TIMEOUT); Horizon testnet answered");
    for (const scheme of ["https", "http"]) {
      const url = `${scheme}://perastellar.xyz/`;
      expect(net.requests.filter((r) => r.url === url)).toEqual([
        { url, redirect: "manual" },
        { url, redirect: "manual" },
      ]);
    }
  });

  it("follows Horizon's next link past a full page", async () => {
    const w = world();
    stx(w, TX.write).effects = Array.from({ length: 201 }, (_, i) => ({ type: "contract_credited", contract: DEMO, amount: String(i) }));
    const { report, store, net } = await verify(w);
    expect(failures(report)).toEqual([]);
    expect((JSON.parse(store.files.get(TX.write)!) as Loose).effects).toHaveLength(201);
    expect(net.requests.map((r) => r.url)).toContain(`${HORIZON_URL}/transactions/${TX.write}/effects?cursor=200&limit=200&order=asc`);
  });

  it("reads published rules from grant_rules_url and keeps a copy with the grant", async () => {
    const w = world();
    const e = entry(w, "auto-pay");
    delete e.grant_rules;
    e.grant_rules_url = RULES_URL;
    const published = { rules: structuredClone(RULES), rulesHash: RULES_HASH, status: "active", manageDataTx: TX.grant, explorer: stellarTxUrl(TX.grant) };
    w.web.set(RULES_URL, { status: 200, body: published });
    const store = createMemoryStore();
    const { report } = await verify(w, { store });
    expect(failures(report)).toEqual([]);
    expect(checkOf(report, "auto-pay.grant_record").detail).toContain("from grant_rules_url");
    expect((JSON.parse(store.files.get(TX.grant)!) as Loose).grant_rules).toEqual([{ url: RULES_URL, body: published }]);

    const offline = await verify(w, { store, offline: true });
    expect(failures(offline.report)).toEqual([]);
    expect(offline.net.requests).toEqual([]);
  });

  it("keeps the rules of every grant_rules_url of one grant", async () => {
    const w = world();
    const otherUrl = `https://rules.pera.example/v1/public/grants/${"9".repeat(64)}`;
    const published = { rules: structuredClone(RULES), rulesHash: RULES_HASH, status: "active", manageDataTx: TX.grant, explorer: stellarTxUrl(TX.grant) };
    const pay = entry(w, "auto-pay");
    delete pay.grant_rules;
    pay.grant_rules_url = RULES_URL;
    // A second auto transaction of the same grant, whose rules were read from another host.
    const write = envelope(OWNER, 7);
    w.horizon.set(write.hash, {
      hash: write.hash,
      ledger: 1600,
      created_at: closedAt(14, 14),
      successful: true,
      source_account: OWNER,
      operations: [invokeOp(DEMO, "set_value", [sc.u32(8)])],
      effects: [],
      envelope_xdr: write.xdr,
    });
    w.entries.push(
      stellarEntry(
        "auto-write",
        "auto",
        write.hash,
        "Write inside the grant",
        "D2, O6",
        { op: "invoke_host_function", contract: DEMO, function: "set_value" },
        { tool: "write", operation_id: "op-write-2", grant_tx: TX.grant, rules_hash: RULES_HASH, expires_at: EXPIRES, grant_rules_url: otherUrl },
      ),
    );
    w.web.set(RULES_URL, { status: 200, body: published });
    w.web.set(otherUrl, { status: 200, body: published });
    const store = createMemoryStore();
    const { report } = await verify(w, { store });
    expect(failures(report)).toEqual([]);
    expect(checkOf(report, "auto-write.grant_record").detail).toContain("from grant_rules_url");
    expect((JSON.parse(store.files.get(TX.grant)!) as Loose).grant_rules).toEqual([
      { url: RULES_URL, body: published },
      { url: otherUrl, body: published },
    ]);

    // Both copies outlive the URLs: offline, and after a run that names only one of them.
    const offline = await verify(w, { store, offline: true });
    expect(failures(offline.report)).toEqual([]);
    w.entries = w.entries.filter((e) => e.id !== "auto-write");
    await verify(w, { store });
    expect((JSON.parse(store.files.get(TX.grant)!) as Loose).grant_rules.map((r: Loose) => r.url)).toEqual([RULES_URL, otherUrl]);
  });

  it("rewrites a stored file only when its content changed", async () => {
    const w = world();
    const store = createMemoryStore();
    await verify(w, { store });
    expect(store.writes).toHaveLength(7);
    await verify(w, { store });
    expect(store.writes).toHaveLength(7);
    stx(w, TX.write).effects.push({ type: "contract_credited", contract: DEMO, amount: "1" });
    await verify(w, { store });
    expect(store.writes.slice(7)).toEqual([TX.write]);
  });
});

describe("archive rule", () => {
  it("keeps checking stored JSON after a testnet reset", async () => {
    const w = world();
    const store = createMemoryStore();
    await verify(w, { store });
    const written = store.writes.length;
    // The reset: Horizon and Iris forget every Stellar transaction, the ledger count starts over and
    // the history Horizon serves starts after the transactions.
    for (const hash of w.horizon.keys()) w.horizon.set(hash, null);
    w.iris.set(TX.burn, null);
    w.latestLedger = 900;
    w.elder = { sequence: 2, closedAt: "2026-12-15T06:00:00Z" };

    const { report, manifest, net } = await verify(w, { store });
    expect(failures(report)).toEqual([]);
    for (const id of ["trustline", "grant", "ask-write", "ask-swap", "ask-bridge", "auto-pay"]) {
      expect(txResult(report, id).source).toBe("archived");
      expect(checkOf(report, `${id}.exists`).detail).toMatch(
        /^archived \(pre-reset\): Horizon's latest ledger 900 is below the stored ledger \d+, and its oldest ledger 2 closed 2026-12-15T06:00:00Z, after the transaction$/,
      );
    }
    expect(checkOf(report, "ask-bridge.iris").status).toBe("pass");
    expect(txResult(report, "mint-ask").source).toBe("live");
    expect(store.writes).toHaveLength(written);
    expect(render(manifest, report)).toContain("| archived (pre-reset) |");
    // Horizon's history is read once for all of them.
    expect(net.requests.filter((r) => r.url === `${HORIZON_URL}/ledgers/2`)).toHaveLength(1);
  });

  it("fails a lost transaction when Horizon's latest ledger is past the stored one", async () => {
    const w = world();
    const store = createMemoryStore();
    await verify(w, { store });
    w.horizon.set(TX.write, null);
    w.latestLedger = 5000;
    const { report } = await verify(w, { store });
    expect(failures(report)).toEqual(["ask-write.exists"]);
    expect(checkOf(report, "ask-write.exists").detail).toBe("not on Horizon (HTTP 404) although its latest ledger 5000 is past the stored ledger 1200");
  });

  it("fails a lost transaction when Horizon's history starts before it: no reset happened", async () => {
    const w = world();
    const store = createMemoryStore();
    await verify(w, { store });
    w.horizon.set(TX.write, null);
    w.latestLedger = 900;
    const { report } = await verify(w, { store });
    expect(failures(report)).toEqual(["ask-write.exists"]);
    expect(checkOf(report, "ask-write.exists").detail).toBe(
      "not on Horizon (HTTP 404), yet no sign of a reset: Horizon's oldest ledger 3 closed 2026-11-30T00:00:00Z, not after the stored transaction (2026-12-14T10:00:00Z)",
    );
  });

  it("fails a hand-made file that names a ledger above Horizon's latest", async () => {
    // The finding's case: a transaction Horizon never saw, a file under its hash that holds another
    // transaction, and a ledger number far above Horizon's.
    const w = world();
    const store = createMemoryStore();
    await verify(w, { store });
    const fake = JSON.parse(store.files.get(TX.write)!) as Loose;
    fake.transaction.ledger = 2_000_000_000;
    const ghost = envelope(OWNER, 8).hash;
    store.files.set(ghost, JSON.stringify(fake));
    w.horizon.set(ghost, null);
    Object.assign(entry(w, "ask-write"), { hash: ghost, explorer: stellarTxUrl(ghost) });
    w.latestLedger = 6_300_000;
    w.elder = { sequence: 2, closedAt: "2026-12-15T06:00:00Z" };
    const { report } = await verify(w, { store });
    expect(failures(report)).toEqual(["ask-write.exists"]);
    expect(checkOf(report, "ask-write.exists").detail).toBe(`not on Horizon (HTTP 404), and the stored JSON is not this transaction's: it is the record of transaction ${TX.write.slice(0, 8)}…`);
  });

  it("fails a file whose hash matches its name but not its envelope", async () => {
    const w = world();
    const store = createMemoryStore();
    await verify(w, { store });
    const fake = JSON.parse(store.files.get(TX.write)!) as Loose;
    fake.transaction.envelope_xdr = ENVELOPES.swap.xdr;
    store.files.set(TX.write, JSON.stringify(fake));
    for (const hash of w.horizon.keys()) w.horizon.set(hash, null);
    w.latestLedger = 900;
    w.elder = { sequence: 2, closedAt: "2026-12-15T06:00:00Z" };
    const { report } = await verify(w, { store });
    expect(failures(report)).toEqual(["ask-write.exists"]);
    expect(checkOf(report, "ask-write.exists").detail).toBe(
      `not on Horizon (HTTP 404), and the stored JSON is not this transaction's: its envelope_xdr hashes to ${TX.swap.slice(0, 8)}… on testnet, not ${TX.write.slice(0, 8)}…`,
    );
  });
});

describe("--offline", () => {
  it("checks the stored JSON without a single request", async () => {
    const w = world();
    const store = createMemoryStore();
    await verify(w, { store });
    const written = store.writes.length;
    const { report, net, manifest } = await verify(w, { store, offline: true });
    expect(net.requests).toEqual([]);
    expect(net.rpcCalls).toEqual([]);
    expect(failures(report)).toEqual([]);
    expect(store.writes).toHaveLength(written);
    expect(checkOf(report, "ask-write.exists").status).toBe("skipped");
    expect(checkOf(report, "video.link").status).toBe("skipped");
    expect(checkOf(report, "perastellar.xyz.retired").status).toBe("skipped");
    // The content checks still run, on the stored JSON.
    for (const key of ["ask-bridge.iris", "ask-bridge.burn", "auto-pay.grant_record", "auto-pay.grant_window", "mint-ask.message", "mint-ask.recipient"]) {
      expect(checkOf(report, key).status).toBe("pass");
    }
    const md = render(manifest, report);
    expect(md).toContain("from the JSON stored in evidence/tx only (--offline)");
    expect(md).toContain("| pass (offline, stored JSON) |");
  });

  it("fails every transaction that has no stored JSON", async () => {
    const { report, net } = await verify(world(), { offline: true });
    expect(net.requests).toEqual([]);
    expect(failures(report)).toEqual(
      ["trustline.exists", "grant.exists", "ask-write.exists", "ask-swap.exists", "ask-bridge.exists", "ask-bridge.iris", "mint-ask.exists", "auto-pay.exists", "auto-pay.grant_record"].sort(),
    );
    expect(checkOf(report, "ask-write.exists").detail).toBe("no stored JSON (offline run)");
  });

  /** A stored file edited after the live run: `edit` gets the parsed JSON and returns what to store under `hash`. */
  type Tamper = [string, string, (files: Map<string, string>) => Loose, string, string];
  const parsedFile = (files: Map<string, string>, hash: string): Loose => JSON.parse(files.get(hash)!) as Loose;
  const TAMPERED: Tamper[] = [
    ["saved under another transaction's name", TX.write, (f) => parsedFile(f, TX.swap), "ask-write.exists", `it is the record of transaction ${TX.swap.slice(0, 8)}…`],
    [
      "written by hand: the hash is right, the envelope is another transaction's",
      TX.write,
      (f) => {
        const d = parsedFile(f, TX.write);
        d.transaction.envelope_xdr = ENVELOPES.swap.xdr;
        return d;
      },
      "ask-write.exists",
      `its envelope_xdr hashes to ${TX.swap.slice(0, 8)}… on testnet, not ${TX.write.slice(0, 8)}…`,
    ],
    [
      "written by hand without an envelope",
      TX.write,
      (f) => {
        const d = parsedFile(f, TX.write);
        delete d.transaction.envelope_xdr;
        return d;
      },
      "ask-write.exists",
      "it has no envelope_xdr to recompute the hash from",
    ],
    [
      "written by hand with an envelope that does not decode",
      TX.write,
      (f) => {
        const d = parsedFile(f, TX.write);
        d.transaction.envelope_xdr = "AAAA";
        return d;
      },
      "ask-write.exists",
      "its envelope_xdr does not decode",
    ],
    [
      "a Base Sepolia record of another transaction",
      MINT,
      (f) => {
        const d = parsedFile(f, MINT);
        d.transaction.hash = `0x${hex32(0x61)}`;
        return d;
      },
      "mint-ask.exists",
      "it is the record of transaction 0x61616161…",
    ],
    [
      "a Base Sepolia receipt of another transaction",
      MINT,
      (f) => {
        const d = parsedFile(f, MINT);
        d.receipt.transactionHash = `0x${hex32(0x62)}`;
        return d;
      },
      "mint-ask.exists",
      "its receipt is for transaction 0x62626262…",
    ],
  ];

  it.each(TAMPERED)("fails a stored file %s", async (_name, hash, edit, key, problem) => {
    const w = world();
    const store = createMemoryStore();
    await verify(w, { store });
    store.files.set(hash, JSON.stringify(edit(store.files)));
    const { report } = await verify(w, { store, offline: true });
    expect(failures(report)).toEqual([key]);
    expect(checkOf(report, key).detail).toBe(`the stored JSON is not this transaction's: ${problem} (offline run)`);
  });

  /** The facilitator wraps the owner's write in a fee bump; Horizon serves it under either hash. */
  const feeBumpOf = (tx: Transaction): { outer: string; xdr: string } => {
    const bump = TransactionBuilder.buildFeeBumpTransaction(FACILITATOR, "200", tx, Networks.TESTNET);
    return { outer: hexOf(bump.hash()), xdr: bump.toEnvelope().toXDR("base64") };
  };

  it.each(["inner", "outer"] as const)("ties a fee bump's record to its %s hash when an entry names that one", async (named) => {
    const w = world();
    const bump = feeBumpOf(ENVELOPES.write.tx);
    const feeBump = { outer: bump.outer, inner: TX.write };
    const hash = feeBump[named];
    // Asked for either hash, Horizon answers with that one in `hash`, the fee bump's envelope and both names.
    const t = stx(w, TX.write);
    w.horizon.delete(TX.write);
    w.horizon.set(hash, { ...t, hash, feeBump, envelope_xdr: bump.xdr });
    Object.assign(entry(w, "ask-write"), { hash, explorer: stellarTxUrl(hash) });
    const store = createMemoryStore();
    const live = await verify(w, { store });
    expect(failures(live.report)).toEqual([]);
    expect((JSON.parse(store.files.get(hash)!) as Loose).transaction).toMatchObject({ hash, inner_transaction: { hash: TX.write }, fee_bump_transaction: { hash: bump.outer } });
    const offline = await verify(w, { store, offline: true });
    expect(failures(offline.report)).toEqual([]);
  });

  it("fails a fee bump's record whose envelope is around another transaction", async () => {
    const w = world();
    const bump = feeBumpOf(ENVELOPES.write.tx);
    Object.assign(stx(w, TX.write), { feeBump: { outer: bump.outer, inner: TX.write }, envelope_xdr: bump.xdr });
    const store = createMemoryStore();
    await verify(w, { store });
    const kept = store.files.get(TX.write)!;
    const other = feeBumpOf(ENVELOPES.swap.tx);
    const offlineWith = async (fields: Loose) => {
      const d = JSON.parse(kept) as Loose;
      Object.assign(d.transaction, fields);
      store.files.set(TX.write, JSON.stringify(d));
      const { report } = await verify(w, { store, offline: true });
      expect(failures(report)).toEqual(["ask-write.exists"]);
      return checkOf(report, "ask-write.exists").detail;
    };
    // The envelope alone swapped: it hashes to neither name.
    expect(await offlineWith({ envelope_xdr: other.xdr })).toBe(
      `the stored JSON is not this transaction's: its envelope_xdr hashes to ${other.outer.slice(0, 8)}… on testnet, not ${TX.write.slice(0, 8)}… (offline run)`,
    );
    // The other fee bump's own hash with it, the inner name kept: the envelope wraps another transaction.
    expect(await offlineWith({ hash: other.outer, envelope_xdr: other.xdr })).toBe(
      `the stored JSON is not this transaction's: its envelope_xdr wraps ${TX.swap.slice(0, 8)}…, not ${TX.write.slice(0, 8)}… (offline run)`,
    );
  });
});

describe("file store", () => {
  let dir: string | undefined;
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  it("writes one JSON file per hash and reads it back", () => {
    dir = mkdtempSync(path.join(os.tmpdir(), "pera-evidence-store-"));
    const store = createFileStore(path.join(dir, "tx"));
    expect(store.read(TX.write)).toBeNull();
    store.write(TX.write, { network: "stellar:testnet", n: 1 });
    expect(readFileSync(path.join(dir, "tx", `${TX.write}.json`), "utf8")).toBe('{\n  "network": "stellar:testnet",\n  "n": 1\n}\n');
    expect(store.read(TX.write)).toEqual({ network: "stellar:testnet", n: 1 });
    store.write(MINT, { network: "base-sepolia" });
    expect(readdirSync(path.join(dir, "tx")).sort()).toEqual([`${MINT}.json`, `${TX.write}.json`].sort());
    expect(() => store.write("../escape", {})).toThrow(/not a transaction hash/);
  });
});

// ---------------------------------------------------------------------------
// docs/evidence.md
// ---------------------------------------------------------------------------

/** Occurrences of `ch` not escaped by a backslash. */
function unescaped(line: string, ch: string): number {
  let n = 0;
  for (let i = 0; i < line.length; i++) {
    if (line[i] === "\\") i++;
    else if (line[i] === ch) n++;
  }
  return n;
}

/** Every row of a table has its header's number of cell separators. */
function expectTableShapes(md: string): void {
  let width: number | null = null;
  for (const line of md.split("\n")) {
    if (!line.startsWith("|")) {
      width = null;
      continue;
    }
    width ??= unescaped(line, "|");
    expect(unescaped(line, "|"), line).toBe(width);
  }
}

const stripEscapes = (s: string): string => s.replace(/\\[\s\S]/g, "");

describe("docs/evidence.md", () => {
  it("states the plan 10 wording and lists every item, entry, link and host", async () => {
    const { report, manifest } = await verify(world());
    const md = render(manifest, report);
    expect(md).toContain("The two modes look the same on chain, and Privy signers are not on chain: the links, the D1 recording and the video show the mode.");
    expect(md).toContain("Verified on 2026-12-16 against Horizon testnet, the Base Sepolia RPC, Circle's Iris sandbox, the links and the hackathon hosts. Result: no check failed (63 checks).");
    for (const item of COVERAGE_ITEMS) expect(md).toContain(`| ${mdText(item.label)} | ${mdText(item.sow)} |`);
    expect(md).toContain("| ask: write | D2, O6 | – | [ask-write](#ask-write) |");
    expect(md).toContain("| ask: sign | D2, O6 | – | missing |");
    expect(md).toContain("| mint after an ask bridge | D2.6 | G3 | [mint-ask](#mint-ask) |");
    // Only transactions get a section; a link entry in the coverage table points at its URL.
    expect(md).toContain(`| MCP server on npm | D2, D3.2 | – | [npm](${NPM}) |`);
    expect(md).not.toContain("(#npm)");
    expect(md).toContain(`| [auto-pay](#auto-pay) | auto | pay | Stellar testnet | D2.7, D2.11 | G1, G2 | [\`${TX.pay.slice(0, 8)}…\`](${stellarTxUrl(TX.pay)}) | [json](../evidence/tx/${TX.pay}.json) | 2026-12-14 | pass |`);
    expect(md).toContain(`[\`0x07070707…\`](${baseTxUrl(MINT)}) | [json](../evidence/tx/${MINT}.json)`);
    expect(md).toContain(`| video | video | D3.5 | – | [Demo video](${VIDEO}) | pass: HTTP 200 (YouTube oEmbed) |`);
    expect(md).toContain("| `perastellar.xyz` | D1 | pass: no HTTP response (ENOTFOUND); Horizon testnet answered |");
    expect(md).toContain("### ask-bridge");
    expect(md).toContain(`- Stored JSON: [evidence/tx/${TX.burn}.json](../evidence/tx/${TX.burn}.json)`);
    expect(md).toContain("- iris: pass. attested 27 → 6");
    for (const g of ["G1", "G2", "G3", "G4", "G5", "G6"]) expect(md).toMatch(new RegExp(`^- ${g}: `, "m"));
    expectTableShapes(md);
  });

  it("names the failing checks of a row", async () => {
    const w = world();
    w.hosts.set("perastellar.xyz", { status: 200 });
    stx(w, TX.write).successful = false;
    const { report, manifest } = await verify(w);
    const md = render(manifest, report);
    expect(md).toContain("Result: 2 of ");
    expect(md).toMatch(/\| 2026-12-14 \| fail: successful \|$/m);
    expect(md).toContain("| `perastellar.xyz` | D1 | fail: still answers: HTTP 200 |");
    // A failed entry is not proof of its plan 10 item.
    expect(md).toContain("| ask: write | D2, O6 | – | failed: [ask-write](#ask-write) |");
  });

  it("lists a passing and a failed entry of one item apart", async () => {
    const w = world();
    // A second ask write whose transaction called another contract's function.
    const drain = envelope(OWNER, 9);
    w.horizon.set(drain.hash, { ...stx(w, TX.write), hash: drain.hash, ledger: 1250, operations: [invokeOp(OTHER_CONTRACT, "drain", [])], envelope_xdr: drain.xdr });
    const second = structuredClone(entry(w, "ask-write"));
    Object.assign(second, { id: "ask-write-2", hash: drain.hash, explorer: stellarTxUrl(drain.hash), operation_id: "op-write-2", ...askFields(4) });
    w.entries.push(second);
    const { report, manifest } = await verify(w);
    expect(failures(report)).toEqual(["ask-write-2.contract"]);
    expect(render(manifest, report)).toContain("| ask: write | D2, O6 | – | [ask-write](#ask-write); failed: [ask-write-2](#ask-write-2) |");
  });

  it("keeps the chain's JSON for every transaction of the committed manifest", () => {
    const parsed = parseManifest(readFileSync(fileURLToPath(new URL("../evidence/evidence.json", import.meta.url)), "utf8"));
    if (!parsed.ok) throw new Error(parsed.issues.join("; "));
    const hashes = parsed.manifest.entries.flatMap((e) => (e.type === "tx" ? [e.hash] : []));
    expect(hashes.length).toBeGreaterThan(0);
    const missing = hashes.filter((h) => !existsSync(fileURLToPath(new URL(`../evidence/tx/${h}.json`, import.meta.url))));
    expect(missing).toEqual([]);
  });

  it("renders the committed manifest's hosts with nothing proven yet", () => {
    const text = readFileSync(fileURLToPath(new URL("../evidence/evidence.json", import.meta.url)), "utf8");
    const parsed = parseManifest(JSON.stringify({ ...JSON.parse(text), entries: [] }));
    if (!parsed.ok) throw new Error(parsed.issues.join("; "));
    expect(parsed.manifest.retired_domains.map((d) => d.host)).toEqual(HOSTS);
    const report: EvidenceReport = { offline: true, results: [], domains: parsed.manifest.retired_domains.map((domain) => ({ domain, checks: [{ name: "retired", status: "skipped", detail: "not checked (offline run)" }] })) };
    const md = render(parsed.manifest, report);
    expect(md).toContain("No transactions yet.");
    expect(md).toContain("No links yet.");
    // Today's live state: only the hosts are read, and both still answer.
    const live: EvidenceReport = { offline: false, results: [], domains: report.domains.map((d) => ({ ...d, checks: [{ name: "retired", status: "fail", detail: "still answers: HTTP 200" }] })) };
    expect(render(parsed.manifest, live)).toContain("Verified on 2026-12-16 against the hackathon hosts. Result: 2 of 2 checks failed.");
    expect(md.match(/\| missing \|$/gm)).toHaveLength(COVERAGE_ITEMS.length);
    expectTableShapes(md);
  });

  it("depends only on the results and the date", async () => {
    const a = await verify(world());
    const b = await verify(world());
    expect(render(a.manifest, a.report)).toBe(render(b.manifest, b.report));
    const first = render(a.manifest, a.report, "2026-12-16").split("\n");
    const second = render(a.manifest, a.report, "2026-12-17").split("\n");
    const changed = first.flatMap((line, i) => (line === second[i] ? [] : [i]));
    expect(changed).toHaveLength(1);
    expect(second[changed[0]!]).toMatch(/^Verified on 2026-12-17 /);
  });

  it("keeps hostile manifest and upstream strings inert", async () => {
    const w = world();
    const title = `T | <img src=x onerror=alert(1)>\n# Injected [x](javascript:alert(1)) ${RLO}exe.pdf`;
    const reason = `Pay https://evil.example now | www.evil.example | me@evil.example **urgent** \`rm\` $x$ &lt; ~~s~~ <b>b</b>${ZWSP}${LRI}`;
    Object.assign(entry(w, "ask-write"), {
      title,
      reason,
      sow: "D2.3 | `x`",
      note: `Note | <script>alert(1)</script>${"\n"}## Fake heading ${"z".repeat(400)}`,
      mcp_client: { name: `evil|client\n## Fake${ESC}[31m`, version: "1.0 | <i>" },
    });
    Object.assign(entry(w, "npm"), { title: "npm ](javascript:alert(1)) [", note: "see <https://evil.example>" });
    w.domains[0]!.note = "host | <b>bold</b>";
    entry(w, "ask-bridge").bridge.registration = registration({ extra: "Memo: | <script> [x](javascript:alert(1))" });
    // An upstream string: Horizon's source account lands in the owner check's detail.
    stx(w, TX.write).source_account = `G|<b>x</b>\n# h${ESC}[2J`;

    const { report, manifest } = await verify(w);
    expect(failures(report)).toEqual(["ask-write.owner"]);
    const md = render(manifest, report);
    expectTableShapes(md);
    expect(md).toContain(`- Title: ${mdText(title)}`);
    for (const ch of [RLO, ZWSP, LRI, ESC]) expect(md.includes(ch)).toBe(false);
    const lines = md.split("\n");
    // The generated-file comment is the only raw HTML.
    expect(lines.filter((l) => /[<>]/.test(stripEscapes(l)))).toEqual([lines[2]]);
    expect(stripEscapes(md)).not.toMatch(/\]\((?:javascript|data|vbscript):/i);
    expect(stripEscapes(md)).not.toMatch(/https:\/\/evil|www\.evil|@evil/);
    for (const line of lines.filter((l) => l.startsWith("#"))) expect(line).toMatch(/^(# Evidence|## [A-Z][a-z]+(?: [a-zA-Z]+)*|### [a-z0-9-]+)$/);

    const printed = summarize(report);
    expect(printed).toContain("FAIL     ask-write");
    for (const ch of [ESC, "\n"]) expect(printed.some((l) => l.includes(ch))).toBe(false);
  });
});

describe("text escaping", () => {
  it("escapes markdown and defuses autolinks", () => {
    expect(mdText("a|b")).toBe("a\\|b");
    expect(mdText("x\n# y")).toBe("x \\# y");
    expect(mdText("<script>alert(1)</script>")).toBe("\\<script\\>alert(1)\\</script\\>");
    expect(mdText("[x](javascript:alert(1))")).toBe("\\[x\\](javascript:alert(1))");
    expect(mdText("**b** _i_ `c` ~s~ $m$ &amp; #h")).toBe("\\*\\*b\\*\\* \\_i\\_ \\`c\\` \\~s\\~ \\$m\\$ \\&amp; \\#h");
    expect(mdText("see https://evil.example, www.evil.example and me@evil.example")).toBe(
      "see https:&#8203;//evil.example, www&#8203;.evil.example and me@&#8203;evil.example",
    );
    expect(mdText("back\\slash")).toBe("back\\\\slash");
  });

  it("drops controls, bidi and zero-width characters and keeps one line", () => {
    expect(mdText(`${RLO}abc${ZWSP}def${ESC}[31m${LRI}`)).toBe("abcdef\\[31m");
    expect(mdText(`a${NEL}b${LS}c\r\nd\te`)).toBe("ab c d e");
    expect(mdText("  padded  ")).toBe("padded");
    expect(mdText("a".repeat(400))).toBe(`${"a".repeat(300)}…`);
  });

  it("builds only https link destinations that cannot end early", () => {
    expect(mdUrl("https://example.com/a(b)[c]|d's")).toBe("https://example.com/a%28b%29%5Bc%5D%7Cd%27s");
    expect(mdUrl("https://example.com/x?q=<a>")).toBe("https://example.com/x?q=%3Ca%3E");
    for (const bad of ["http://example.com/", "javascript:alert(1)", "https://user:pw@example.com/", "not a url"]) expect(mdUrl(bad)).toBeNull();
    expect(mdLink("click", "javascript:alert(1)")).toBe("click");
    expect(mdLink("a]b", "https://example.com/")).toBe("[a\\]b](https://example.com/)");
    expect(mdRelLink("json", "../evidence/tx/ab.json")).toBe("[json](../evidence/tx/ab.json)");
    for (const bad of ["../a b.json", "//evil.example/x", "javascript:alert(1)"]) expect(mdRelLink("json", bad)).toBe("json");
    expect(mdCode("abcd1234…")).toBe("`abcd1234…`");
    expect(mdCode("a`b")).toBe("a\\`b");
  });
});

// ---------------------------------------------------------------------------
// Manifest schema and coverage
// ---------------------------------------------------------------------------

describe("manifest schema", () => {
  const REJECTED: [string, (w: World) => void, RegExp][] = [
    ["a duplicate id", (w) => void (entry(w, "ask-swap").id = "ask-write"), /^entries\.3\.id: duplicate id ask-write/],
    ["a swap without its route", (w) => void delete entry(w, "ask-swap").route, /^entries\.3\.route: route is required for swap/],
    ["a route on another tool", (w) => void (entry(w, "ask-write").route = "classic"), /^entries\.2\.route: /],
    ["a bridge entry without its mint entry", (w) => void (w.entries = w.entries.filter((e) => e.id !== "mint-ask")), /^entries\.4\.bridge\.mint: add the mint/],
    ["a mint of another operation", (w) => void (entry(w, "mint-ask").operation_id = "op-other"), /^entries\.5\.operation_id: the mint belongs to operation 5d0c/],
    ["a mint no bridge entry names", (w) => void (entry(w, "ask-bridge").bridge.mint = `0x${hex32(96)}`), /^entries\.5\.hash: exactly one bridge entry must name this mint/],
    ["an auto entry without its rules", (w) => void delete entry(w, "auto-pay").grant_rules, /^entries\.6\.grant_rules: give the grant rules/],
    ["a contract on another operation", (w) => void (entry(w, "trustline").expect.contract = DEMO), /^entries\.0\.expect\.op: contract and function apply to invoke_host_function only/],
    ["a contract call without its contract", (w) => void delete entry(w, "ask-write").expect.contract, /^entries\.2\.expect\.contract: invoke_host_function needs the contract called$/],
    ["a contract call without its function", (w) => void delete entry(w, "ask-write").expect.function, /^entries\.2\.expect\.function: invoke_host_function needs the function called$/],
    [
      "a Soroswap swap that names no contract",
      (w) => void (entry(w, "ask-swap").expect = { op: "path_payment_strict_send", recipient: OWNER }),
      /^entries\.3\.expect\.contract: a Soroswap swap names the router or aggregator it called in expect\.contract$/,
    ],
    ["an http link", (w) => void (entry(w, "npm").url = "http://www.npmjs.com/package/pera-mcp"), /^entries\.8\.url: expected an https URL/],
    ["a link with credentials", (w) => void (entry(w, "npm").url = "https://user:pass@example.com/"), /^entries\.8\.url: /],
    ["an id that is a heading anchor", (w) => void (entry(w, "npm").id = "coverage"), /^entries\.8\.id: this id is a heading anchor/],
    ["a short hash", (w) => void (entry(w, "ask-write").hash = "abc"), /^entries\.2\.hash: expected a Stellar transaction hash/],
    ["an unknown field", (w) => void (entry(w, "ask-write").extra = 1), /^entries\.2: Unrecognized key/],
    ["an upper-case host", (w) => void (w.domains[0]!.host = "PeraStellar.xyz"), /^retired_domains\.0\.host: /],
    ["a wildcard host", (w) => void (w.domains[0]!.host = "*.perastellar.xyz"), /^retired_domains\.0\.host: /],
    ["a duplicate host", (w) => void (w.domains[1]!.host = "perastellar.xyz"), /^retired_domains\.1\.host: duplicate host/],
  ];

  it.each(REJECTED)("rejects %s", (_name, mutate, issue) => {
    const w = world();
    mutate(w);
    const parsed = parseManifest(manifestOf(w));
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.issues.some((i) => issue.test(i)), parsed.issues.join("\n")).toBe(true);
  });

  it("rejects another schema version and text that is not JSON", () => {
    const v2 = parseManifest({ ...manifestOf(world()), schema_version: 2 });
    expect(!v2.ok && v2.issues.some((i) => i.startsWith("schema_version: "))).toBe(true);
    const text = parseManifest("{");
    expect(!text.ok && text.issues[0]!.startsWith("not JSON: ")).toBe(true);
  });

  it("maps entries to the plan 10 items and their gaps", async () => {
    const w = world();
    const { report, manifest } = await verify(w);
    const rows = Object.fromEntries(coverage(manifest, report).map((r) => [r.item.key, r.entryIds]));
    expect(rows).toMatchObject({ trustline: ["trustline"], gate: [], "ask-write": ["ask-write"], "ask-swap": ["ask-swap"], "ask-bridge": ["ask-bridge"], "mint-ask": ["mint-ask"], grant: ["grant"], "auto-pay": ["auto-pay"], "mint-auto": [], video: ["video"], npm: ["npm"] });
    expect(coverage(manifest, report).flatMap((r) => r.failedIds)).toEqual([]);
    const byId = Object.fromEntries(manifest.entries.map((e) => [e.id, deviationsOf(e)]));
    expect(byId).toMatchObject({ "auto-pay": ["G1", "G2"], "mint-ask": ["G3"], grant: ["G1", "G2"], "ask-write": [], trustline: [] });

    // A classic swap does not prove the Soroswap row.
    entry(w, "ask-swap").route = "classic";
    const classic = parseManifest(manifestOf(w));
    if (!classic.ok) throw new Error(classic.issues.join("; "));
    expect(coverage(classic.manifest, report).find((r) => r.item.key === "ask-swap")?.entryIds).toEqual([]);
  });

  /** The grant row's entries: [passing, failed]. */
  const grantRow = (manifest: EvidenceManifest, report: EvidenceReport): [string[], string[]] => {
    const row = coverage(manifest, report).find((r) => r.item.key === "grant")!;
    return [row.entryIds, row.failedIds];
  };

  it("proves the grant record only with a rules_hash whose value the chain holds", async () => {
    // Without rules_hash nothing compares the pera.grant value: any owner manage_data would do.
    const plain = world();
    delete entry(plain, "grant").rules_hash;
    const a = await verify(plain);
    expect(failures(a.report)).toEqual([]);
    expect(grantRow(a.manifest, a.report)).toEqual([[], []]);
    expect(deviationsOf(a.manifest.entries.find((e) => e.id === "grant")!)).toEqual([]);

    // The kill transaction: it deletes pera.grant, so its value is not the rules hash.
    const kill = world();
    Object.assign(stx(kill, TX.grant), {
      operations: [
        { type: "manage_data", type_i: 10, name: GRANT_DATA_NAME, value: null },
        { type: "bump_sequence", type_i: 11, bump_to: "4294967400" },
      ],
      effects: [{ type: "data_removed", type_i: 42, account: OWNER, name: GRANT_DATA_NAME }],
    });
    const b = await verify(kill);
    expect(failures(b.report)).toEqual(["auto-pay.grant_record", "grant.grant_value"]);
    expect(grantRow(b.manifest, b.report)).toEqual([[], ["grant"]]);
  });

  it("does not let a change_trust for another asset prove the USDC trustline", async () => {
    const w = world();
    Object.assign(stx(w, TX.trustline).operations[0]!, { asset_code: "EURC", limit: "0.0000000" });
    const { report, manifest } = await verify(w);
    expect(failures(report)).toEqual(["trustline.trustline"]);
    const row = coverage(manifest, report).find((r) => r.item.key === "trustline")!;
    expect([row.entryIds, row.failedIds]).toEqual([[], ["trustline"]]);
  });
});

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

describe("evidence-verify CLI", () => {
  it("parses its arguments", () => {
    expect(parseArgs([], "/repo")).toEqual({ offline: false, date: null, manifest: "/repo/evidence/evidence.json", out: "/repo/docs/evidence.md", txDir: "/repo/evidence/tx" });
    expect(parseArgs(["--offline", "--date", "2026-12-16", "--manifest", "m.json"], "/repo")).toMatchObject({ offline: true, date: "2026-12-16", manifest: path.resolve("m.json") });
    expect(parseArgs(["--date", "2026-02-30"])).toEqual({ error: "--date must be a date such as 2026-12-21" });
    expect(parseArgs(["--date"])).toMatchObject({ error: expect.stringMatching(/^--date needs a value/) });
    expect(parseArgs(["--out", "--offline"])).toMatchObject({ error: expect.stringMatching(/^--out needs a value/) });
    expect(parseArgs(["--bogus"])).toMatchObject({ error: expect.stringMatching(/^unknown argument "--bogus"/) });
  });

  it("takes BASE_SEPOLIA_RPC_URL when set and never repeats a bad one", () => {
    expect(baseSepoliaRpcUrl({})).toBe(DEFAULT_BASE_SEPOLIA_RPC_URL);
    expect(baseSepoliaRpcUrl({ BASE_SEPOLIA_RPC_URL: "" })).toBe(DEFAULT_BASE_SEPOLIA_RPC_URL);
    expect(baseSepoliaRpcUrl({ BASE_SEPOLIA_RPC_URL: "  " })).toBe(DEFAULT_BASE_SEPOLIA_RPC_URL);
    expect(baseSepoliaRpcUrl({ BASE_SEPOLIA_RPC_URL: "https://base-sepolia.example/v2/rpc-key-123" })).toBe("https://base-sepolia.example/v2/rpc-key-123");
    const bad = baseSepoliaRpcUrl({ BASE_SEPOLIA_RPC_URL: "wss://base-sepolia.example/rpc-key-123" });
    expect(bad).toEqual({ error: "BASE_SEPOLIA_RPC_URL must be an http(s) URL" });
  });

  let dir: string | undefined;
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  function cliSetup(w: World, env: Record<string, string> = {}) {
    const root = mkdtempSync(path.join(os.tmpdir(), "pera-evidence-cli-"));
    dir = root;
    mkdirSync(path.join(root, "evidence"), { recursive: true });
    writeFileSync(path.join(root, "evidence", "evidence.json"), JSON.stringify(manifestOf(w)));
    const net = fakeNet(w);
    const out = { logs: [] as string[], errors: [] as string[], rpcUrls: [] as string[] };
    const deps: CliDeps = {
      fetch: net.fetch,
      connect: net.connect,
      env,
      baseTransport: (url) => {
        out.rpcUrls.push(url);
        return net.transport;
      },
      today: () => "2026-12-16",
      log: (line) => out.logs.push(line),
      error: (line) => out.errors.push(line),
      root,
    };
    return { root, net, deps, out };
  }

  it("verifies, keeps the JSON, writes docs/evidence.md and exits 0", async () => {
    const { root, net, deps, out } = cliSetup(world(), { BASE_SEPOLIA_RPC_URL: "https://base-sepolia.example/v2/rpc-key-123" });
    expect(await runCli([], deps)).toBe(0);
    expect(out.errors).toEqual([]);
    expect(out.rpcUrls).toEqual(["https://base-sepolia.example/v2/rpc-key-123"]);
    expect(out.logs.join("\n")).not.toContain("rpc-key-123");
    expect(out.logs.at(-2)).toBe("evidence: 63 checks, 0 failed");
    const md = readFileSync(path.join(root, "docs", "evidence.md"), "utf8");
    expect(md).toContain("Verified on 2026-12-16 against");
    expect(md).toContain(`[json](../evidence/tx/${TX.write}.json)`);
    const files = readdirSync(path.join(root, "evidence", "tx")).sort();
    expect(files).toEqual([...Object.values(TX), MINT].map((h) => `${h}.json`).sort());
    for (const f of files) expect(readFileSync(path.join(root, "evidence", "tx", f), "utf8")).not.toContain("rpc-key-123");
    expect(net.unknown).toEqual([]);

    // Offline over the files just written: no request, same verdict.
    const offline = fakeNet(world());
    expect(await runCli(["--offline", "--date", "2026-12-17"], { ...deps, fetch: offline.fetch, connect: offline.connect, baseTransport: () => offline.transport })).toBe(0);
    expect(offline.requests).toEqual([]);
    expect(offline.connects).toEqual([]);
    expect(offline.rpcCalls).toEqual([]);
    expect(readFileSync(path.join(root, "docs", "evidence.md"), "utf8")).toContain("Verified on 2026-12-17 from the JSON stored in evidence/tx only");
  });

  it("uses the public Base Sepolia endpoint when no RPC URL is set", async () => {
    const { deps, out } = cliSetup(world());
    expect(await runCli(["--date", "2026-12-16"], deps)).toBe(0);
    expect(out.rpcUrls).toEqual([DEFAULT_BASE_SEPOLIA_RPC_URL]);
  });

  it("exits 1 while a hackathon host still answers", async () => {
    const w = world();
    w.hosts.set("perastellar.xyz", { status: 200 });
    const { deps, out } = cliSetup(w);
    expect(await runCli([], deps)).toBe(1);
    expect(out.logs).toContain("FAIL     perastellar.xyz (retired)");
    expect(out.logs).toContain("         retired: still answers: HTTP 200");
  });

  it("exits 2 on bad arguments, a missing or invalid manifest, or a bad RPC URL", async () => {
    const { root, deps, out } = cliSetup(world());
    expect(await runCli(["--bogus"], deps)).toBe(2);
    expect(await runCli(["--manifest", path.join(root, "missing.json")], deps)).toBe(2);
    expect(out.errors.at(-1)).toMatch(/^cannot read .*missing\.json: ENOENT$/);
    writeFileSync(path.join(root, "evidence", "evidence.json"), JSON.stringify({ schema_version: 2, entries: [], retired_domains: [] }));
    expect(await runCli([], deps)).toBe(2);
    expect(out.errors.at(-1)).toMatch(/^invalid manifest .*evidence\.json:\n {2}schema_version: /);
    writeFileSync(path.join(root, "evidence", "evidence.json"), JSON.stringify({ schema_version: 1, entries: [], retired_domains: [] }));
    expect(await runCli([], { ...deps, env: { BASE_SEPOLIA_RPC_URL: "ftp://rpc-key-123" } })).toBe(2);
    expect(out.errors.join("\n")).not.toContain("rpc-key-123");
  });

  it(
    "runs when started through a symlink to the repository",
    () => {
      const root = mkdtempSync(path.join(os.tmpdir(), "pera-evidence-link-"));
      dir = root;
      const link = path.join(root, "repo");
      symlinkSync(REPO_ROOT, link, "dir");
      const manifest = path.join(root, "evidence.json");
      writeFileSync(manifest, JSON.stringify({ schema_version: 1, entries: [], retired_domains: [] }));
      const out = path.join(root, "evidence.md");
      const args = [path.join(link, "scripts", "evidence-verify.ts"), "--offline", "--date", "2026-12-16", "--manifest", manifest, "--out", out, "--tx-dir", path.join(root, "tx")];
      const r = spawnSync(path.join(REPO_ROOT, "node_modules", ".bin", "tsx"), args, { cwd: REPO_ROOT, encoding: "utf8", timeout: CLI_TIMEOUT_MS });
      if (r.error) throw r.error;
      expect(r.status, r.stderr).toBe(0);
      expect(r.stdout).toContain("evidence: 0 checks, 0 failed");
      expect(readFileSync(out, "utf8")).toContain("Verified on 2026-12-16 from the JSON stored in evidence/tx only");
    },
    CLI_TIMEOUT_MS,
  );
});

// ---------------------------------------------------------------------------
// Retired hosts on loopback: real sockets, no fakes
// ---------------------------------------------------------------------------

describe("checkRetired on loopback", () => {
  const servers: TcpServer[] = [];
  const sockets = new Set<Socket>();
  afterEach(async () => {
    for (const s of sockets) s.destroy();
    sockets.clear();
    await Promise.all(servers.splice(0).map((s) => new Promise<void>((resolve) => s.close(() => resolve()))));
  });

  async function listen(server: TcpServer): Promise<number> {
    server.on("connection", (s: Socket) => {
      sockets.add(s);
      s.on("close", () => sockets.delete(s));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    servers.push(server);
    return (server.address() as AddressInfo).port;
  }

  /** A port nothing listens on: taken from the OS, then released. */
  async function closedPort(): Promise<number> {
    const s = createTcpServer();
    await new Promise<void>((resolve) => s.listen(0, "127.0.0.1", resolve));
    const { port } = s.address() as AddressInfo;
    await new Promise<void>((resolve) => s.close(() => resolve()));
    return port;
  }

  // Short timeouts keep the silent case fast; production keeps 15 s (above undici's 10 s connect timeout).
  const o = { fetch: globalThis.fetch, connect: tcpConnect, timeoutMs: 500, attempts: 1, retryDelayMs: 0 };

  it("passes when nothing listens on either port", async () => {
    const ports = { https: await closedPort(), http: await closedPort() };
    expect(await checkRetired("127.0.0.1", o, ports)).toEqual({ name: "retired", status: "pass", detail: "no HTTP response (ECONNREFUSED)" });
  });

  it("fails a server that takes the connection and never answers", async () => {
    // A hung deploy: the TCP connection is accepted, no byte comes back, the request times out.
    const port = await listen(createTcpServer(() => {}));
    const ports = { https: port, http: await closedPort() };
    expect(await checkRetired("127.0.0.1", o, ports)).toEqual({ name: "retired", status: "fail", detail: `still answers: port ${port} accepts connections` });
  });

  it("fails a server that answers plain http only", async () => {
    const port = await listen(createHttpServer((_req, res) => res.end("still here")));
    const ports = { https: await closedPort(), http: port };
    expect(await checkRetired("127.0.0.1", o, ports)).toEqual({ name: "retired", status: "fail", detail: "still answers: HTTP 200 over plain http" });
  });
});
