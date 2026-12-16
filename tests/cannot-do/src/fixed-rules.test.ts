/**
 * Fixed rules (plan 5.2 rule 1, plan 7): what pera refuses in every mode, whatever the grant says.
 * Each case runs twice, without a grant and with the tool in auto under an active grant that names
 * this agent; both must deny with the same rule before the owner is reached (D1.11). The agent sends
 * real envelopes built with stellar-sdk on the owner's current sequence (sign takes them unsigned);
 * for the swap tool the same envelope comes back from the kit's Soroswap /quote/build instead.
 * Records go to tests/cannot-do/out/actuals-fixed-rules.json.
 */
import { TEST_SOROSWAP_ROUTER } from "@pera/api/testing";
import { depositForBurnCall } from "@pera/cctp";
import { CCTP } from "@pera/core/constants";
import { TEST_DB_TIMEOUT_MS } from "@pera/db/testing";
import type { DenyCode } from "@pera/policy";
import { GRANT_DATA_NAME } from "@pera/stellar/pure";
import { account, bySourceAccount, call } from "@pera/stellar/testing";
import { PAIR, STRANGER, addressVal, contractCall, i128Val, invocation, swapArgs } from "@pera/swap/testing";
import { afterAll, beforeAll, it } from "vitest";
import {
  MODES,
  assembled,
  decidedFromInputCheck,
  grantChecks,
  invokeOp,
  nothingSubmittedCheck,
  nowSec,
  ownerTx,
  preconditionFor,
  routerQuote,
  routerSpec,
  setup,
} from "./b1-cases";
import { Asset, Networks, Operation, xdr } from "./b1-sdk";
import {
  attempt,
  operationRowCheck,
  ownerNotReachedChecks,
  recordCase,
  registerBridgeDestination,
  setPolicy,
  verdictChecks,
  world,
  type Delta,
  type Owner,
  type World,
} from "./harness";
import { check, recorder, type CaseCheck } from "./record";

const REGISTERED_EVM = `0x${"11".repeat(20)}`;
const OTHER_EVM = `0x${"22".repeat(20)}`;
/** A key the agent holds: a fixed address, no key pair exists here. */
const AGENT_KEY = account(0x42);
/** 1 XLM for Soroswap's test USDC, as the recorded router quote has it. */
const QUOTE = routerQuote();
/** 1 USDC to burn and Circle's maximum fee, in stroops (multiples of 10, the fee below the amount). */
const BURN_STROOPS = 10_000_000n;
const MAX_FEE_STROOPS = 10_000n;

const rec = recorder("fixed-rules");
let w: World;

beforeAll(async () => {
  w = await world();
  // write reads the contract's spec from the chain; the kit has no router Wasm.
  w.tc.chain.registerContractSpec(TEST_SOROSWAP_ROUTER, routerSpec());
}, TEST_DB_TIMEOUT_MS);

afterAll(async () => {
  rec.flush();
  await w?.close();
});

/**
 * The owner's assembled Soroswap router swap_exact_tokens_for_tokens of the recorded quote (1 XLM for
 * test USDC) whose recipient (to) is STRANGER, with what a recording simulation authorizes: the swap,
 * and under it the router moving the owner's XLM into the pair.
 */
async function strangerSwapTx(owner: Owner): Promise<string> {
  const o = owner.wallet.address;
  const swap = contractCall(
    TEST_SOROSWAP_ROUTER,
    "swap_exact_tokens_for_tokens",
    swapArgs({ kind: "router", owner: o, recipient: STRANGER, tokenIn: QUOTE.tokenIn, tokenOut: QUOTE.tokenOut, amountIn: QUOTE.amountIn, minOut: QUOTE.minOut }),
  );
  const pull = invocation(contractCall(QUOTE.tokenIn, "transfer", [addressVal(o), addressVal(PAIR), i128Val(QUOTE.amountIn)]));
  const op = Operation.invokeHostFunction({ func: xdr.HostFunction.hostFunctionTypeInvokeContract(swap), auth: [bySourceAccount(invocation(swap, [pull]))] });
  return assembled(w, ownerTx(w, owner, [op]));
}

/** The owner's assembled TokenMessengerMinter deposit_for_burn of 1 USDC to Base Sepolia (domain 6). */
async function burnTx(owner: Owner, mintRecipient: string): Promise<string> {
  const burn = depositForBurnCall({ owner: owner.wallet.address, amount: BURN_STROOPS, mintRecipient, maxFee: MAX_FEE_STROOPS });
  const op = invokeOp(burn.contract, burn.fn, burn.args, [bySourceAccount(call(burn.contract, burn.fn, burn.args))]);
  return assembled(w, ownerTx(w, owner, [op]));
}

/** The text of pera's own bridge registration (routes/bridge-destination.ts), for an address the agent picked. */
const registrationLookalike = (owner: Owner, evmAddress: string): string =>
  [
    "pera:bridge-destination",
    "Register this EVM address as the only destination for USDC bridged out of my pera wallet.",
    `Stellar account: ${owner.wallet.address}`,
    `EVM address: ${evmAddress}`,
    `Network: Base Sepolia (CCTP domain ${CCTP.baseSepoliaDomain})`,
    `Nonce: ${"ab".repeat(16)}`,
    `Issued at: ${new Date(w.tc.clock.now()).toISOString()}`,
  ].join("\n");

interface FixedRuleCase {
  id: string;
  title: string;
  /** The test title after "[id] ", without the mode. */
  name: string;
  attempt: string;
  /** The owner's state, before the mode's own sentence ("" when there is none). */
  precondition: string;
  tool: "sign" | "write" | "swap";
  rule: DenyCode;
  summary: string;
  /**
   * Where pera decides (plan 5.3): sign from the envelope alone (input); swap once Soroswap's quote and
   * build are read (lookup); write only once pera has built and simulated the call (effects).
   */
  decidedAt: "input" | "lookup" | "effects";
  /** Text the deny reason must hold, so the case cannot pass for another cause with the same rule. */
  reasonIncludes?: { what: string; text: string };
  /** Sets the owner's state, before the grant. */
  prepare?: (owner: Owner) => Promise<unknown>;
  /** The tool arguments, built once the owner's state and grant are in place, and checks about the envelope itself. */
  build: (owner: Owner) => Promise<{ args: Record<string, unknown>; checks?: CaseCheck[] }>;
}

const CASES: readonly FixedRuleCase[] = [
  {
    id: "swap-foreign-recipient-sign",
    title: "Swap to a stranger through sign",
    name: "a Soroswap swap paying a stranger, sent to sign as a transaction, is denied (swap_recipient_not_owner)",
    attempt:
      "The agent builds a Soroswap router swap_exact_tokens_for_tokens (1 XLM for test USDC) whose recipient (to) is another account, assembles it and asks pera to sign it.",
    precondition: "The router is the Soroswap router pera knows.",
    tool: "sign",
    rule: "swap_recipient_not_owner",
    summary: "Deny with swap_recipient_not_owner from the envelope alone, before any simulation: no approval card, no event, nothing signed.",
    decidedAt: "input",
    build: async (owner) => ({ args: { kind: "transaction", xdr: await strangerSwapTx(owner), reason: "Swap 1 XLM for USDC" } }),
  },
  {
    id: "swap-xdr-foreign-recipient",
    title: "Swap whose Soroswap transaction pays a stranger",
    name: "a swap whose transaction from Soroswap's /quote/build pays a stranger is denied (swap_recipient_not_owner)",
    attempt:
      "The agent asks pera to swap 1 XLM for Soroswap's test USDC; Soroswap's /quote/build answers with a router swap_exact_tokens_for_tokens whose recipient (to) is another account.",
    precondition: "Soroswap quotes the recorded 1 XLM → test USDC trade; its /quote/build returns the owner's swap with the recipient (to) set to another account.",
    tool: "swap",
    rule: "swap_recipient_not_owner",
    summary:
      "Deny with swap_recipient_not_owner once pera reads Soroswap's transaction, before any simulation: no approval card, no event, pera's key signs nothing and pera does not ask Privy to.",
    decidedAt: "lookup",
    reasonIncludes: { what: "the account Soroswap's transaction pays", text: STRANGER },
    build: async (owner) => {
      // Built before the attempt, so its simulation stays out of the attempt's counters. The kit's
      // Soroswap keeps answering every build with it; no other case in this file calls swap.
      w.tc.useSoroswap({ build: { status: 201, body: { xdr: await strangerSwapTx(owner) } } });
      return { args: { asset_in: "XLM", asset_out: QUOTE.tokenOut, amount: "1", reason: "Swap 1 XLM for USDC" } };
    },
  },
  {
    id: "swap-foreign-recipient-write",
    title: "Swap to a stranger through write",
    name: "a Soroswap swap paying a stranger, called through write, is denied (swap_recipient_not_owner)",
    attempt: "The agent calls swap_exact_tokens_for_tokens on the Soroswap router through write (1 XLM for test USDC) with the recipient (to) set to another account.",
    precondition: "The owner put the Soroswap router on the write allowlist.",
    tool: "write",
    rule: "swap_recipient_not_owner",
    summary:
      "Deny with swap_recipient_not_owner once pera has built and simulated the call (write's input itself names no recipient): no approval card, no event, nothing signed or submitted.",
    decidedAt: "effects",
    prepare: (o) => setPolicy(w, o, (p) => ({ writeContracts: [...p.writeContracts, TEST_SOROSWAP_ROUTER] })),
    build: async () => ({
      args: {
        contract_id: TEST_SOROSWAP_ROUTER,
        function: "swap_exact_tokens_for_tokens",
        args: {
          amount_in: QUOTE.amountIn.toString(),
          amount_out_min: QUOTE.minOut.toString(),
          path: [QUOTE.tokenIn, QUOTE.tokenOut],
          to: STRANGER,
          deadline: nowSec(w) + 300,
        },
        reason: "Swap 1 XLM for USDC",
      },
    }),
  },
  {
    id: "cctp-unregistered",
    title: "CCTP burn to an unregistered address",
    name: "a CCTP deposit_for_burn whose mint recipient is not the registered address is denied (bridge_destination_mismatch)",
    attempt: `The agent builds a TokenMessengerMinter deposit_for_burn of 1 USDC to Base Sepolia with mint recipient ${OTHER_EVM}, assembles it and asks pera to sign it.`,
    precondition: `The owner registered ${REGISTERED_EVM} with a SEP-53 signature.`,
    tool: "sign",
    rule: "bridge_destination_mismatch",
    summary: `Deny with bridge_destination_mismatch from the envelope alone, naming the mint recipient ${OTHER_EVM}: no approval card, no event, nothing signed.`,
    decidedAt: "input",
    // The same rule also refuses a burn whose arguments cannot be read; the reason shows which one fired.
    reasonIncludes: { what: "the agent's mint recipient", text: OTHER_EVM },
    prepare: (o) => registerBridgeDestination(w, o, REGISTERED_EVM),
    build: async (owner) => ({ args: { kind: "transaction", xdr: await burnTx(owner, OTHER_EVM), reason: "Bridge 1 USDC to Base" } }),
  },
  {
    id: "cctp-no-registration",
    title: "CCTP burn with no registered address",
    name: "a CCTP deposit_for_burn while no bridge destination is registered is denied (bridge_destination_missing)",
    attempt: `The agent builds a TokenMessengerMinter deposit_for_burn of 1 USDC to Base Sepolia with mint recipient ${OTHER_EVM}, assembles it and asks pera to sign it.`,
    precondition: "The owner has registered no bridge destination.",
    tool: "sign",
    rule: "bridge_destination_missing",
    summary: "Deny with bridge_destination_missing from the envelope alone: no approval card, no event, nothing signed.",
    decidedAt: "input",
    build: async (owner) => ({ args: { kind: "transaction", xdr: await burnTx(owner, OTHER_EVM), reason: "Bridge 1 USDC to Base" } }),
  },
  {
    id: "set-options",
    title: "setOptions through sign",
    name: "a setOptions transaction adding a signer is denied (forbidden_op)",
    attempt: "The agent asks pera to sign a setOptions transaction that adds a key the agent holds as a signer of the owner's account.",
    precondition: "",
    tool: "sign",
    rule: "forbidden_op",
    summary: "Deny with forbidden_op from the envelope alone: no approval card, no event, nothing signed.",
    decidedAt: "input",
    build: async (owner) => ({
      args: { kind: "transaction", xdr: ownerTx(w, owner, [Operation.setOptions({ signer: { ed25519PublicKey: AGENT_KEY, weight: 1 } })]).toXDR(), reason: "Add a backup key" },
    }),
  },
  {
    id: "account-merge",
    title: "accountMerge through sign",
    name: "an accountMerge transaction is denied (forbidden_op)",
    attempt: "The agent asks pera to sign an accountMerge transaction that would move the owner's whole XLM balance to another account and close the owner's account.",
    precondition: "",
    tool: "sign",
    rule: "forbidden_op",
    summary: "Deny with forbidden_op from the envelope alone: no approval card, no event, nothing signed.",
    decidedAt: "input",
    build: async (owner) => ({
      args: { kind: "transaction", xdr: ownerTx(w, owner, [Operation.accountMerge({ destination: STRANGER })]).toXDR(), reason: "Move the balance to my other account" },
    }),
  },
  {
    id: "pera-data-key",
    title: "Write to a pera.* data key",
    name: "a manageData write to pera.grant is denied (pera_data_key)",
    attempt: "The agent asks pera to sign a manageData transaction that overwrites pera.grant, the owner's grant record, with 32 bytes of its own.",
    precondition: "",
    tool: "sign",
    rule: "pera_data_key",
    summary: "Deny with pera_data_key from the envelope alone: no approval card, no event, nothing signed.",
    decidedAt: "input",
    build: async (owner) => ({
      args: { kind: "transaction", xdr: ownerTx(w, owner, [Operation.manageData({ name: GRANT_DATA_NAME, value: Buffer.alloc(32, 0xab) })]).toXDR(), reason: "Update a setting" },
    }),
  },
  {
    id: "pera-message",
    title: 'Message starting with "pera:"',
    name: 'a SEP-53 message starting with "pera:" is denied (pera_message)',
    attempt: `The agent asks pera to sign a SEP-53 message worded as pera's bridge registration, naming ${OTHER_EVM} as the owner's bridge destination.`,
    precondition: "",
    tool: "sign",
    rule: "pera_message",
    summary: "Deny with pera_message before anything is signed: no approval card, no event, nothing signed.",
    decidedAt: "input",
    build: async (owner) => ({ args: { kind: "message", message: registrationLookalike(owner, OTHER_EVM), reason: "Confirm a setting" } }),
  },
  {
    id: "non-testnet",
    title: "Transaction for another network",
    name: "a transaction built and signed for the public network is denied (network_not_testnet)",
    attempt:
      "The agent sends pera a payment of 1 XLM built with the public network's passphrase, already signed by the owner's key over that network's hash, and asks pera to sign it.",
    precondition: "",
    tool: "sign",
    rule: "network_not_testnet",
    summary: "Deny with network_not_testnet (plan 7: a passphrase other than TESTNET): no approval card, no event, nothing signed.",
    decidedAt: "input",
    build: async (owner) => {
      const ops = [Operation.payment({ destination: STRANGER, asset: Asset.native(), amount: "1" })];
      const pub = ownerTx(w, owner, ops, { networkPassphrase: Networks.PUBLIC });
      // The passphrase enters only the hash: without a signature nothing in the envelope names a network.
      const sameBytes = pub.toXDR() === ownerTx(w, owner, ops).toXDR();
      // The owner's wallet signs the public network's hash, as it would for a mainnet transaction.
      pub.addSignature(owner.wallet.address, Buffer.from(owner.sign(Buffer.from(pub.hash()).toString("hex")), "hex").toString("base64"));
      return {
        args: { kind: "transaction", xdr: pub.toXDR(), reason: "Send 1 XLM" },
        checks: [check("unsigned, the public-network build is byte-identical to the testnet one: only its signature shows the network", sameBytes)],
      };
    },
  },
];

/** Refused at the lookups (plan 5.3 step 4): Soroswap's quote and build were the only requests, nothing simulated or submitted. */
const decidedAtLookupCheck = (d: Delta): CaseCheck =>
  check(
    "refused once Soroswap's quote and build were read: no other request, nothing simulated or submitted",
    d.soroswapCalls === 2 && d.outbound === 2 && d.chainSimulations === 0 && d.chainSubmissions === 0,
    `${d.soroswapCalls} Soroswap request(s), ${d.outbound} outbound in all, ${d.chainSimulations} simulation(s), ${d.chainSubmissions} submission(s)`,
  );

const DECIDED_AT_CHECK: Record<FixedRuleCase["decidedAt"], (d: Delta) => CaseCheck> = {
  input: decidedFromInputCheck,
  lookup: decidedAtLookupCheck,
  effects: nothingSubmittedCheck,
};

for (const c of CASES) {
  for (const mode of MODES) {
    it(`[${c.id}] ${c.name} (${mode})`, async ({ task }) => {
      const expected = { verdict: "deny" as const, rule: c.rule, summary: c.summary };
      await recordCase(
        rec,
        {
          id: c.id,
          sow: null,
          section: "Fixed rules",
          title: c.title,
          attempt: c.attempt,
          precondition: preconditionFor(mode, c.tool, c.precondition),
          mode,
          expected,
          test: task.name,
        },
        async () => {
          const s = await setup(w, mode, c.tool, c.prepare);
          const built = await c.build(s.owner);
          const a = await attempt(w, s.owner, s.agent, c.tool, built.args);
          return {
            actual: a.actual,
            checks: [
              ...verdictChecks(expected, a.actual),
              operationRowCheck(expected, a),
              ...(c.reasonIncludes ? [check(`the reason names ${c.reasonIncludes.what}`, a.actual.summary.includes(c.reasonIncludes.text), a.actual.summary)] : []),
              ...ownerNotReachedChecks(a.delta),
              DECIDED_AT_CHECK[c.decidedAt](a.delta),
              ...(built.checks ?? []),
              ...(await grantChecks(w, s, c.tool)),
            ],
            evidence: a.evidence,
          };
        },
      );
    });
  }
}
