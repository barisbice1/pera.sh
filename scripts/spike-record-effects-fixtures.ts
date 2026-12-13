/**
 * Records real Stellar testnet simulations as offline fixtures for the effects decoder
 * (packages/stellar/src/pure/effects/fixtures/*.json). Run by hand when the fixtures need refreshing:
 *
 *   pnpm --filter @pera/scripts exec tsx spike-record-effects-fixtures.ts
 *
 * Uses throwaway accounts (Keypair.random + Friendbot). The only thing ever signed is the throwaway
 * owner's own USDC trustline, and only if the approve simulation needs it; every other transaction
 * is simulated, never submitted.
 */
import { mkdir, writeFile } from "node:fs/promises";
import { Address, Asset, Keypair, nativeToScVal, Operation, rpc, TransactionBuilder, xdr } from "@stellar/stellar-sdk";
import type { Transaction } from "@stellar/stellar-sdk";
import { CCTP, FRIENDBOT_URL, NETWORK_PASSPHRASE, RPC_URL, USDC, XLM_SAC } from "@pera/core/constants";

/** api.soroswap.finance/api/testnet/router and soroswap/core public/testnet.contracts.json (2026-12-13). */
const SOROSWAP_ROUTER = "CCJUD55AG6W5HAI5LRVNKAE5WDP5XGZBUDS5WNTIVDU7O264UZZE7BRD";
/** Soroswap's testnet "USDC" (soroswap/core public/tokens.json): a SEP-41 token, not Circle's SAC. */
const SOROSWAP_TEST_USDC = "CB3TLW74NBIOT3BUWOZ3TUM6RFDF6A4GVIRUQRQZABG5KPOUL4JJOV2F";

const OUT_DIR = new URL("../packages/stellar/src/pure/effects/fixtures/", import.meta.url);
const server = new rpc.Server(RPC_URL);

interface Recording {
  envelopeXdr: string;
  rawSimulation: rpc.Api.RawSimulateTransactionResponse;
}

async function friendbot(address: string): Promise<void> {
  const res = await fetch(`${FRIENDBOT_URL}?addr=${encodeURIComponent(address)}`);
  if (!res.ok) throw new Error(`friendbot ${address}: HTTP ${res.status} ${await res.text()}`);
}

async function build(source: string, op: xdr.Operation): Promise<Transaction> {
  const account = await server.getAccount(source);
  return new TransactionBuilder(account, { fee: "100", networkPassphrase: NETWORK_PASSPHRASE }).addOperation(op).setTimeout(300).build();
}

/** The raw RPC response, exactly what rpc.parseRawSimulation expects (the SDK's default request: recording auth, v2 credentials). */
async function simulate(tx: Transaction): Promise<Recording> {
  return { envelopeXdr: tx.toXdr(), rawSimulation: await server._simulateTransaction(tx) };
}

async function save(name: string, owner: string, description: string, context: Record<string, string | number>, rec: Recording): Promise<void> {
  const fixture = { description, recordedAt: new Date().toISOString(), owner, context, ...rec };
  await writeFile(new URL(`${name}.json`, OUT_DIR), `${JSON.stringify(fixture, null, 2)}\n`);
  const err = rec.rawSimulation.error;
  console.log(`${name}: ${err ? `simulation failed: ${err.split("\n")[0] ?? ""}` : `ok, minResourceFee ${rec.rawSimulation.minResourceFee ?? "?"}`}`);
}

const i128 = (n: bigint): xdr.ScVal => nativeToScVal(n, { type: "i128" });
const addr = (a: string): xdr.ScVal => new Address(a).toScVal();
const invoke = (contract: string, fn: string, args: xdr.ScVal[]): xdr.Operation => Operation.invokeContractFunction({ contract, function: fn, args });

await mkdir(OUT_DIR, { recursive: true });
const ownerKp = Keypair.random();
const owner = ownerKp.publicKey();
const recipient = Keypair.random().publicKey();
await Promise.all([friendbot(owner), friendbot(recipient)]);
console.log(`owner ${owner}, recipient ${recipient}`);

// (1) XLM SAC transfer, owner is the transaction source: auth comes back as source-account credentials.
const xlmAmount = 125_000_000n;
const transferArgs = [addr(owner), addr(recipient), i128(xlmAmount)];
await save(
  "xlm-sac-transfer",
  owner,
  "XLM SAC transfer of 12.5 XLM from the owner (transaction source) to another account.",
  { recipient, amount: xlmAmount.toString(), contract: XLM_SAC },
  await simulate(await build(owner, invoke(XLM_SAC, "transfer", transferArgs))),
);

// (2) The same transfer with the recipient as transaction source (the x402 facilitator shape): the
// owner's authorization comes back as an address-credential entry.
await save(
  "xlm-sac-transfer-owner-auth-entry",
  owner,
  "XLM SAC transfer of 12.5 XLM from the owner to another account that is also the transaction source; the owner signs an address-credential auth entry.",
  { recipient, amount: xlmAmount.toString(), contract: XLM_SAC, txSource: recipient },
  await simulate(await build(recipient, invoke(XLM_SAC, "transfer", transferArgs))),
);

// (3) Soroswap router swap XLM → Soroswap test USDC (SEP-41 token), output to the owner.
const swapIn = 100_000_000n;
const deadline = BigInt(Math.floor(Date.now() / 1000) + 3600);
await save(
  "soroswap-swap-xlm-usdc",
  owner,
  "Soroswap router swap_exact_tokens_for_tokens: 10 XLM → Soroswap test USDC (SEP-41), amount_out_min 0, to = owner.",
  { router: SOROSWAP_ROUTER, tokenIn: XLM_SAC, tokenOut: SOROSWAP_TEST_USDC, amountIn: swapIn.toString(), deadline: deadline.toString() },
  await simulate(
    await build(
      owner,
      invoke(SOROSWAP_ROUTER, "swap_exact_tokens_for_tokens", [
        i128(swapIn),
        i128(0n),
        xdr.ScVal.scvVec([addr(XLM_SAC), addr(SOROSWAP_TEST_USDC)]),
        addr(owner),
        nativeToScVal(deadline, { type: "u64" }),
      ]),
    ),
  ),
);

// (4) Circle USDC SAC approve to the CCTP TokenMessengerMinter. If it fails without a USDC trustline,
// the failure is kept as a fixture and the trustline is added before recording again.
const approveAmount = 10_000_000n;
const liveUntil = (await server.getLatestLedger()).sequence + 120;
const approveOp = (): xdr.Operation => invoke(USDC.sac, "approve", [addr(owner), addr(CCTP.tokenMessengerMinter), i128(approveAmount), nativeToScVal(liveUntil, { type: "u32" })]);
const approveContext = { spender: CCTP.tokenMessengerMinter, amount: approveAmount.toString(), liveUntilLedger: liveUntil, contract: USDC.sac };
const approveDescription = "Circle USDC SAC approve(owner, TokenMessengerMinter, 1 USDC, latest ledger + 120).";
const firstApprove = await simulate(await build(owner, approveOp()));
if (firstApprove.rawSimulation.error) {
  await save("usdc-approve-no-trustline", owner, `${approveDescription} The owner has no USDC trustline yet.`, approveContext, firstApprove);
  const trust = await build(owner, Operation.changeTrust({ asset: new Asset(USDC.code, USDC.issuer) }));
  trust.sign(ownerKp);
  const sent = await server.sendTransaction(trust);
  if (sent.status !== "PENDING") throw new Error(`trustline submit: ${sent.status}`);
  const done = await server.pollTransaction(sent.hash, { attempts: 30 });
  if (done.status !== "SUCCESS") throw new Error(`trustline tx ${sent.hash}: ${done.status}`);
  console.log(`trustline added: ${sent.hash}`);
  await save("usdc-approve", owner, `${approveDescription} With the owner's USDC trustline.`, approveContext, await simulate(await build(owner, approveOp())));
} else {
  await save("usdc-approve", owner, `${approveDescription} Succeeds without a USDC trustline (the SAC stores allowances in contract data).`, approveContext, firstApprove);
}

// (5) A failing simulation: more XLM than the owner holds.
await save(
  "xlm-sac-transfer-insufficient-balance",
  owner,
  "XLM SAC transfer of 1,000,000 XLM from an owner funded with 10,000 XLM: the simulation fails.",
  { recipient, amount: "10000000000000", contract: XLM_SAC },
  await simulate(await build(owner, invoke(XLM_SAC, "transfer", [addr(owner), addr(recipient), i128(10_000_000_000_000n)]))),
);
