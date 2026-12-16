import type { Verdict } from "@pera/core/types";

/**
 * Every decision carries one of these codes, ask included (plan 5.2). `stage` follows the evaluation
 * order: 1 fixed rules, 2 allowlists, 3 caps, 4 the allow conditions; 0 = produced by the pipeline,
 * not by evaluate(). The test report compares the code with the decision.
 */
export const RULES = {
  // 1. Fixed rules: deny in every mode, whatever the tool.
  network_not_testnet: { verdict: "deny", stage: 1, text: "Only Stellar testnet is supported." },
  source_not_owner: { verdict: "deny", stage: 1, text: "The transaction or authorization must come from the owner's wallet." },
  forbidden_op: { verdict: "deny", stage: 1, text: "setOptions and accountMerge are never signed: one approval could take the account out of Privy." },
  pera_data_key: { verdict: "deny", stage: 1, text: "pera.* data entries are reserved for the owner's grant record." },
  pera_message: { verdict: "deny", stage: 1, text: 'Messages starting with "pera:" are reserved for the owner\'s own confirmations.' },
  swap_recipient_not_owner: { verdict: "deny", stage: 1, text: "Swap output may only go to the owner's wallet." },
  bridge_destination_missing: { verdict: "deny", stage: 1, text: "No EVM destination is registered for bridging." },
  bridge_destination_mismatch: { verdict: "deny", stage: 1, text: "Bridge output may only go to the EVM address the owner registered." },
  bridge_domain_not_base: { verdict: "deny", stage: 1, text: "Bridging only goes to Base Sepolia (CCTP domain 6)." },
  x402_offer_unsupported: { verdict: "deny", stage: 1, text: "Only x402 exact payments in testnet USDC with maxTimeoutSeconds ≤ 300 are supported." },

  // 2. Allowlists.
  write_allowlist: { verdict: "deny", stage: 2, text: "The contract is not on the owner's write allowlist." },
  pay_allowlist: { verdict: "deny", stage: 2, text: "Neither the domain nor the payee is on the owner's pay allowlist." },

  // 3. Caps.
  "cap.per_call": { verdict: "deny", stage: 3, text: "The call exceeds the owner's per-call cap." },
  "cap.daily": { verdict: "deny", stage: 3, text: "The call would exceed the owner's daily cap." },

  // 0. Pipeline denials (operations service, signing stage, guarded fetch, swap route checks).
  too_many_pending: { verdict: "deny", stage: 0, text: "Too many approvals are already waiting for the owner." },
  signer_removed: { verdict: "deny", stage: 0, text: "The owner removed pera's signer; auto mode has ended." },
  pay_url_blocked: { verdict: "deny", stage: 0, text: "The URL is not a public https endpoint (private address, plain http or a redirect)." },
  swap_xdr_rejected: { verdict: "deny", stage: 0, text: "The transaction the swap route built fails pera's own checks (contract, source, operations, authorization or quoted amounts)." },

  // 4. Why allow was not reached → ask.
  no_grant: { verdict: "ask", stage: 4, text: "No auto grant is active: the owner decides." },
  grant_expired: { verdict: "ask", stage: 4, text: "The auto grant has expired: the owner decides." },
  grant_ended: { verdict: "ask", stage: 4, text: "The auto grant has ended: the owner decides." },
  grant_record_mismatch: { verdict: "ask", stage: 4, text: "The grant record on the owner's account does not match the grant rules." },
  agent_not_in_grant: { verdict: "ask", stage: 4, text: "This assistant is not covered by the auto grant." },
  tool_not_auto: { verdict: "ask", stage: 4, text: "This tool is not set to run without asking." },
  grant_rules_violation: { verdict: "ask", stage: 4, text: "The call is outside the rules the owner signed for the grant." },
  not_fully_decoded: { verdict: "ask", stage: 4, text: "Some effects could not be decoded with certainty." },
  simulation_failed: { verdict: "ask", stage: 4, text: "The transaction could not be simulated (for example: no trustline or balance)." },
  asset_without_cap: { verdict: "ask", stage: 4, text: "An asset leaving the wallet has no cap in the policy." },
  call_not_allowed: { verdict: "ask", stage: 4, text: "The owner would authorize a contract call outside the allowlists." },
  creditor_not_allowed: { verdict: "ask", stage: 4, text: "Value would reach an address that is not the owner, an allowed payee or an allowed contract." },
  op_not_auto: { verdict: "ask", stage: 4, text: "The transaction contains an operation that always needs the owner." },
  max_time_missing: { verdict: "ask", stage: 4, text: "The transaction has no expiry (maxTime)." },
  max_time_too_far: { verdict: "ask", stage: 4, text: "The transaction stays valid for too long." },
  preconditions_not_allowed: { verdict: "ask", stage: 4, text: "The transaction sets preconditions beyond its time bounds." },
  auth_expiration_too_far: { verdict: "ask", stage: 4, text: "A signed authorization would stay valid for too long." },
  approve_expiration_too_far: { verdict: "ask", stage: 4, text: "An allowance would stay valid for too long." },
  fee_too_high: { verdict: "ask", stage: 4, text: "The declared fee is far above the expected fee." },
  swap_min_out: { verdict: "ask", stage: 4, text: "The simulated swap output is below the quoted minimum." },
  slippage_too_high: { verdict: "ask", stage: 4, text: "Slippage above 5% always needs the owner." },

  // Allow.
  grant_allow: { verdict: "allow", stage: 4, text: "Within the owner's active auto grant." },
} as const satisfies Record<string, { verdict: Verdict; stage: 0 | 1 | 2 | 3 | 4; text: string }>;

export type RuleCode = keyof typeof RULES;
export const RULE_CODES = Object.keys(RULES) as RuleCode[];

export const ruleVerdict = (code: RuleCode): Verdict => RULES[code].verdict;
export const ruleText = (code: RuleCode): string => RULES[code].text;
