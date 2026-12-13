/**
 * Offline x402 world for tests: one local HTTP server that plays the paid resource (402 +
 * PAYMENT-REQUIRED, then PAYMENT-RESPONSE), a facilitator that really verifies the signed auth entry,
 * Soroban RPC (getLatestLedger, simulateTransaction) and Horizon (ledger close times).
 * No keys here: the payer signs with whatever signer the test wires in.
 */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { USDC } from "@pera/core";
import {
  Address,
  Keypair,
  Networks,
  SorobanDataBuilder,
  StrKey,
  TransactionBuilder,
  buildAuthorizationEntryPreimage,
  hash,
  type Transaction,
  xdr,
} from "@stellar/stellar-sdk";
import { decodePaymentSignatureHeader, encodePaymentRequiredHeader, encodePaymentResponseHeader } from "@x402/core/http";
import type { PaymentRequired, PaymentRequirements } from "@x402/core/types";

export interface FakeX402Config {
  payTo: string;
  amount: string;
  maxTimeoutSeconds: number;
  asset: string;
  areFeesSponsored: boolean;
  /** Offers listed before the Stellar one (e.g. a Base offer). */
  extraAccepts: PaymentRequirements[];
  latestLedger: number;
  /** Seconds between ledgers reported by Horizon; null answers 404 (the client then assumes 5 s). */
  ledgerSeconds: number | null;
  /** Auth entry credentials the fake RPC records: legacy or CAP-71 (default). */
  credentials: "address" | "addressV2";
  /** Changes the invocation the fake RPC asks the payer to authorize (guard tests). */
  tamper: ((inv: xdr.SorobanAuthorizedInvocation) => xdr.SorobanAuthorizedInvocation) | null;
  /** The fake RPC fails the simulation the way core does for a payer without a USDC trustline. */
  simulationError: "trustline" | null;
  /** The resource answers 200 without asking for payment. */
  free: boolean;
  /** No PAYMENT-REQUIRED header on the 402. */
  omitHeader: boolean;
  paidDelayMs: number;
  paidStatus: number;
  paidBody: string | Uint8Array;
  paidContentType: string;
  /** Answer the paid request with a redirect. */
  paidRedirect: boolean;
  /** The facilitator refuses every payment. */
  rejectPayment: boolean;
  settlementTx: string;
}

export interface VerifiedPayment {
  owner: string;
  payTo: string;
  amount: string;
  expiration: number;
  credentials: string;
  preimageHashHex: string;
}

export interface FakeX402Server {
  /** http://127.0.0.1:PORT */
  base: string;
  /** 127.0.0.1:PORT, the value for allowHttpHost. */
  host: string;
  /** The paid resource. */
  resourceUrl: string;
  rpcConfig: { url: string; horizonUrl: string };
  config: FakeX402Config;
  /** The Stellar offer as currently advertised. */
  offer(): PaymentRequirements;
  stats: { unpaid: number; paid: number; rpc: Record<string, number>; horizon: number };
  payments: VerifiedPayment[];
  rejections: string[];
  close(): Promise<void>;
}

/** A fixed, valid payee: arbitrary public key bytes, no secret exists for it. */
export const FAKE_PAY_TO = StrKey.encodeEd25519PublicKey(Buffer.alloc(32, 7));
export const FAKE_SETTLEMENT_TX = "a".repeat(64);

const HEADER_XDR = Buffer.alloc(324).toString("base64");
const META_XDR = Buffer.alloc(412).toString("base64");

function defaults(): FakeX402Config {
  return {
    payTo: FAKE_PAY_TO,
    amount: "100000",
    maxTimeoutSeconds: 60,
    asset: USDC.sac,
    areFeesSponsored: true,
    extraAccepts: [],
    latestLedger: 1000,
    ledgerSeconds: 5,
    credentials: "addressV2",
    tamper: null,
    simulationError: null,
    free: false,
    omitHeader: false,
    paidDelayMs: 0,
    paidStatus: 200,
    paidBody: JSON.stringify({ city: "Ankara", tempC: 21 }),
    paidContentType: "application/json",
    paidRedirect: false,
    rejectPayment: false,
    settlementTx: FAKE_SETTLEMENT_TX,
  };
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

function send(res: ServerResponse, status: number, headers: Record<string, string>, body: string | Uint8Array = ""): void {
  res.writeHead(status, headers);
  res.end(body);
}

const addressCredsOf = (creds: xdr.SorobanCredentials): xdr.SorobanAddressCredentials | null =>
  creds.type === "sorobanCredentialsAddress" ? creds.address : creds.type === "sorobanCredentialsAddressV2" ? creds.addressV2 : null;

export async function startFakeX402(overrides: Partial<FakeX402Config> = {}): Promise<FakeX402Server> {
  const config: FakeX402Config = { ...defaults(), ...overrides };
  const stats = { unpaid: 0, paid: 0, rpc: {} as Record<string, number>, horizon: 0 };
  const payments: VerifiedPayment[] = [];
  const rejections: string[] = [];
  let nonce = 7000n;
  let base = "";

  const offer = (): PaymentRequirements => ({
    scheme: "exact",
    network: "stellar:testnet",
    asset: config.asset,
    amount: config.amount,
    payTo: config.payTo,
    maxTimeoutSeconds: config.maxTimeoutSeconds,
    extra: { areFeesSponsored: config.areFeesSponsored },
  });
  const paymentRequired = (): PaymentRequired => ({
    x402Version: 2,
    resource: { url: `${base}/weather`, description: "Weather in Ankara", mimeType: "application/json" },
    accepts: [...config.extraAccepts, offer()],
  });

  /** The facilitator's side: the signed entry must be exactly the offer's transfer, signed by its `from`. */
  function verify(header: string): { ok: true; payment: VerifiedPayment } | { ok: false; reason: string } {
    const no = (reason: string) => ({ ok: false as const, reason });
    let p: { x402Version?: number; accepted?: PaymentRequirements; payload?: { transaction?: string } };
    try {
      p = decodePaymentSignatureHeader(header) as typeof p;
    } catch {
      return no("bad_header");
    }
    const o = offer();
    const a = p.accepted;
    if (p.x402Version !== 2 || !a) return no("bad_version");
    if (a.scheme !== o.scheme || a.network !== o.network || a.asset !== o.asset || a.amount !== o.amount || a.payTo !== o.payTo || a.maxTimeoutSeconds !== o.maxTimeoutSeconds) {
      return no("accepted_mismatch");
    }
    let tx: Transaction;
    try {
      tx = TransactionBuilder.fromXDR(p.payload?.transaction ?? "", Networks.TESTNET) as Transaction;
    } catch {
      return no("bad_transaction");
    }
    const op = tx.operations[0];
    if (tx.operations.length !== 1 || !op || op.type !== "invokeHostFunction") return no("bad_operation");
    if (op.func.type !== "hostFunctionTypeInvokeContract") return no("bad_function");
    const call = op.func.invokeContract;
    if (Address.fromScAddress(call.contractAddress).toString() !== o.asset || call.functionName.toStringStrict() !== "transfer") return no("bad_call");
    const [fromV, toV, amountV] = call.args;
    if (!fromV || fromV.type !== "scvAddress" || !toV || toV.type !== "scvAddress" || !amountV || amountV.type !== "scvI128") return no("bad_args");
    const from = Address.fromScAddress(fromV.address).toString();
    const amount = (BigInt.asIntN(64, amountV.i128.hi) << 64n) + BigInt.asUintN(64, amountV.i128.lo);
    if (Address.fromScAddress(toV.address).toString() !== o.payTo || amount !== BigInt(o.amount)) return no("bad_transfer");
    const auth = op.auth ?? [];
    const entry = auth[0];
    if (auth.length !== 1 || !entry) return no("bad_auth");
    const creds = addressCredsOf(entry.credentials);
    if (!creds || Address.fromScAddress(creds.address).toString() !== from) return no("bad_credentials");
    if (creds.signatureExpirationLedger > config.latestLedger + Math.ceil(o.maxTimeoutSeconds / 5) + 2) return no("expiration_too_far");
    const preimage = buildAuthorizationEntryPreimage(entry, creds.signatureExpirationLedger, Networks.TESTNET);
    const digest = hash(preimage.toXdr());
    const sig = creds.signature;
    const node = sig.type === "scvVec" && sig.vec && sig.vec.length === 1 ? sig.vec[0] : undefined;
    if (!node || node.type !== "scvMap" || !node.map) return no("bad_signature_shape");
    const field = (name: string) => {
      const e = node.map!.find((m) => m.key.type === "scvSymbol" && m.key.sym.toStringStrict() === name);
      return e && e.val.type === "scvBytes" ? e.val.bytes.toBytes() : null;
    };
    const pk = field("public_key");
    const signature = field("signature");
    if (!pk || !signature) return no("bad_signature_shape");
    const signer = StrKey.encodeEd25519PublicKey(Buffer.from(pk));
    if (signer !== from || !Keypair.fromPublicKey(signer).verify(digest, signature)) return no("bad_signature");
    return {
      ok: true,
      payment: {
        owner: from,
        payTo: o.payTo,
        amount: o.amount,
        expiration: creds.signatureExpirationLedger,
        credentials: entry.credentials.type,
        preimageHashHex: Buffer.from(digest).toString("hex"),
      },
    };
  }

  function simulate(params: { transaction?: string }): unknown {
    const tx = TransactionBuilder.fromXDR(params.transaction ?? "", Networks.TESTNET) as Transaction;
    const op = tx.operations[0];
    if (!op || op.type !== "invokeHostFunction" || op.func.type !== "hostFunctionTypeInvokeContract") {
      return { latestLedger: config.latestLedger, error: "fake rpc: not a contract call" };
    }
    const call = op.func.invokeContract;
    const fromV = call.args[0];
    if (!fromV || fromV.type !== "scvAddress") return { latestLedger: config.latestLedger, error: "fake rpc: no from" };
    if (config.simulationError === "trustline") {
      // Diagnostic event shape @x402/stellar reads to raise TrustlineMissingError.
      const event = new xdr.DiagnosticEvent({
        inSuccessfulContractCall: false,
        event: new xdr.ContractEvent({
          ext: xdr.ExtensionPoint.v0(),
          contractId: null,
          type: xdr.ContractEventType.diagnostic,
          body: xdr.ContractEventBody.v0(
            new xdr.ContractEventV0({
              topics: [xdr.ScVal.scvSymbol("error")],
              data: xdr.ScVal.scvVec([xdr.ScVal.scvString("trustline entry is missing for account"), fromV]),
            }),
          ),
        }),
      });
      return { latestLedger: config.latestLedger, error: "HostError: Error(Contract, #13)", events: [event.toXdr("base64")] };
    }
    let inv = new xdr.SorobanAuthorizedInvocation({ function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(call), subInvocations: [] });
    if (config.tamper) inv = config.tamper(inv);
    nonce += 1n;
    const addressCreds = new xdr.SorobanAddressCredentials({ address: fromV.address, nonce, signatureExpirationLedger: 0, signature: xdr.ScVal.scvVoid() });
    const credentials =
      config.credentials === "address"
        ? xdr.SorobanCredentials.sorobanCredentialsAddress(addressCreds)
        : xdr.SorobanCredentials.sorobanCredentialsAddressV2(addressCreds);
    const entry = new xdr.SorobanAuthorizationEntry({ credentials, rootInvocation: inv });
    return {
      latestLedger: config.latestLedger,
      minResourceFee: "1000",
      transactionData: new SorobanDataBuilder().build().toXdr("base64"),
      results: [{ auth: [entry.toXdr("base64")], xdr: xdr.ScVal.scvVoid().toXdr("base64") }],
      events: [],
    };
  }

  async function onRpc(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = (await readJson(req)) as { id?: unknown; method?: string; params?: unknown };
    const method = body.method ?? "";
    stats.rpc[method] = (stats.rpc[method] ?? 0) + 1;
    let result: unknown;
    if (method === "getLatestLedger") {
      result = { id: "fake", sequence: config.latestLedger, protocolVersion: 23, closeTime: String(Math.floor(Date.now() / 1000)), headerXdr: HEADER_XDR, metadataXdr: META_XDR };
    } else if (method === "simulateTransaction") {
      result = simulate((body.params ?? {}) as { transaction?: string });
    } else {
      send(res, 200, { "content-type": "application/json" }, JSON.stringify({ jsonrpc: "2.0", id: body.id ?? 1, error: { code: -32601, message: `fake rpc: ${method}` } }));
      return;
    }
    send(res, 200, { "content-type": "application/json" }, JSON.stringify({ jsonrpc: "2.0", id: body.id ?? 1, result }));
  }

  function onHorizon(res: ServerResponse): void {
    stats.horizon += 1;
    if (config.ledgerSeconds === null) {
      send(res, 404, { "content-type": "application/json" }, "{}");
      return;
    }
    const now = Date.now();
    const step = config.ledgerSeconds * 1000;
    const records = Array.from({ length: 20 }, (_, i) => ({ sequence: config.latestLedger - i, closed_at: new Date(now - i * step).toISOString() }));
    send(res, 200, { "content-type": "application/hal+json" }, JSON.stringify({ _links: {}, _embedded: { records } }));
  }

  async function onResource(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (config.free) {
      send(res, 200, { "content-type": "application/json" }, JSON.stringify({ free: true }));
      return;
    }
    const signature = req.headers["payment-signature"];
    if (typeof signature !== "string") {
      stats.unpaid += 1;
      const headers: Record<string, string> = { "content-type": "application/json" };
      if (!config.omitHeader) headers["PAYMENT-REQUIRED"] = encodePaymentRequiredHeader(paymentRequired());
      send(res, 402, headers, JSON.stringify({ error: "payment required" }));
      return;
    }
    stats.paid += 1;
    const v = verify(signature);
    if (!v.ok || config.rejectPayment) {
      const reason = v.ok ? "rejected" : v.reason;
      rejections.push(reason);
      send(res, 402, {
        "content-type": "application/json",
        "PAYMENT-REQUIRED": encodePaymentRequiredHeader(paymentRequired()),
        "PAYMENT-RESPONSE": encodePaymentResponseHeader({ success: false, errorReason: reason, transaction: "", network: "stellar:testnet" }),
      }, JSON.stringify({ error: reason }));
      return;
    }
    payments.push(v.payment);
    if (config.paidDelayMs > 0) await new Promise((r) => setTimeout(r, config.paidDelayMs));
    if (res.destroyed) return;
    if (config.paidRedirect) {
      send(res, 302, { location: "http://169.254.169.254/latest/meta-data/" });
      return;
    }
    send(res, config.paidStatus, {
      "content-type": config.paidContentType,
      "PAYMENT-RESPONSE": encodePaymentResponseHeader({ success: true, transaction: config.settlementTx, network: "stellar:testnet", payer: v.payment.owner }),
    }, config.paidBody);
  }

  const server = createServer((req, res) => {
    const path = (req.url ?? "/").split("?")[0] ?? "/";
    const handle = async () => {
      if (req.method === "POST" && path === "/rpc") return onRpc(req, res);
      if (req.method === "GET" && path === "/horizon/ledgers") return onHorizon(res);
      if (req.method === "GET" && path.startsWith("/weather")) return onResource(req, res);
      send(res, 404, { "content-type": "text/plain" }, "not found");
    };
    handle().catch((e: unknown) => {
      if (!res.headersSent) send(res, 500, { "content-type": "text/plain" }, String(e));
      else res.destroy();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  base = `http://127.0.0.1:${port}`;

  return {
    base,
    host: `127.0.0.1:${port}`,
    resourceUrl: `${base}/weather?city=Ankara`,
    rpcConfig: { url: `${base}/rpc`, horizonUrl: `${base}/horizon` },
    config,
    offer,
    stats,
    payments,
    rejections,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
