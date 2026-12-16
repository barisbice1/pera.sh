/**
 * The decoded effects of an artefact the owner would sign (plan 5.3). Produced by
 * @pera/stellar/pure (decodeTransaction / decodeAuthEntry / decodeMessage) and consumed by
 * evaluate(). Everything is JSON-safe so it can be stored in operations.effects and shown on cards.
 *
 * Conventions:
 * - Amounts: non-negative base-10 integer strings in the asset's smallest unit (stroops).
 * - Assets: the asset's Soroban contract id. Classic assets use their SAC id (native XLM included),
 *   so a payment op and a SAC transfer of the same asset share one key.
 * - Addresses: G… (accounts; muxed M… are resolved to their G… base) or C… (contracts).
 */

/** JSON-safe ScVal: integers wider than 32 bits as base-10 strings, bytes as 0x-hex, addresses as strings. */
export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

/** Where a value movement was read from. */
export type FlowSource = "sac_event" | "sep41_event" | "classic_op" | "auth_tree";

export interface Flow {
  /** Asset contract id. */
  asset: string;
  /** Smallest-unit amount. */
  amount: string;
  /**
   * Outflows: the recipient (G…/C…), "burn", "clawback", or the B… id of a claimable balance the
   * owner creates. Inflows: the sender (G…/C…, or "mint").
   */
  counterparty: string;
  source: FlowSource;
  /**
   * True when the emitting/called contract is a verified Stellar Asset Contract: its id equals
   * Asset.contractId(TESTNET) of the asset named in the CAP-67 event topic, or it is a known SAC
   * from the registry. Classic-op flows are always true.
   */
  verifiedSac: boolean;
}

/** An allowance the owner grants (approve). The policy counts `amount` as an outflow. */
export interface Allowance {
  asset: string;
  spender: string;
  amount: string;
  expirationLedger: number;
  source: FlowSource;
  verifiedSac: boolean;
}

export interface DecodedCall {
  contract: string;
  fn: string;
  args: JsonValue[];
  /**
   * The transaction's own host function: invokeContract, or for createContract/createContractV2 a
   * "__constructor" call on the derived contract id.
   */
  root: boolean;
  /**
   * Part of an authorization tree the owner signs: an address-credential entry (CAP-71 address
   * forms included) whose address is the owner, or a source-account credential entry when the owner
   * is the operation's or transaction's source. A tree where the owner only appears as a delegate
   * counts too, and also sets fullyDecoded false.
   */
  authorizedByOwner: boolean;
  /** 0 = root of its tree (or the host function); sub-invocations increase it. */
  depth: number;
}

export interface DecodedOp {
  index: number;
  /** xdr OperationType name, e.g. "payment", "pathPaymentStrictSend", "invokeHostFunction". */
  type: string;
  /** Explicit operation source (G…); null = the transaction source. */
  source: string | null;
  /**
   * Type-specific fields, JSON-safe (assets as { contractId, code, issuer }, amounts as stroop
   * strings). The policy reads: `destination` (G…) of payment, pathPaymentStrictSend,
   * pathPaymentStrictReceive, createAccount and accountMerge; `asset` of changeTrust; `name` of manageData.
   */
  details: { [key: string]: JsonValue };
}

export interface DecodedEffects {
  kind: "transaction" | "auth_entry" | "message";
  /** CAIP-2 network the artefact is bound to; "stellar:testnet" for everything pera hashes itself (messages included). */
  network: string;
  /** Transaction source (the inner transaction's for fee bumps), or the auth entry's credential address; null for messages. */
  source: string | null;
  /** Who pays the fee: the fee-bump fee source, else the transaction source; null for non-transactions. */
  feeSource: string | null;
  ops: DecodedOp[];
  /** The transaction carries an invokeHostFunction operation. */
  soroban: boolean;
  hostFunction: "invokeContract" | "createContract" | "createContractV2" | "uploadContractWasm" | null;
  /** Maximum fee the envelope allows, in stroops (the outer fee when fee-bumped). */
  declaredFee: string | null;
  /**
   * Fee bumps only: the inner transaction's own fee in stroops (with the resource fee for Soroban). The
   * owner signs the inner transaction, which can be submitted without the bump: its source then pays
   * up to this fee. Absent for every other kind.
   */
  innerFee?: string;
  /** minResourceFee + inclusion fee from simulation (Soroban transactions only). */
  simulatedFee: string | null;
  /** Unix seconds; maxTime 0 means no upper bound. */
  timeBounds: { minTime: number; maxTime: number } | null;
  /**
   * Transaction preconditions set beyond timeBounds, by name: "ledgerBounds", "minSeqNum",
   * "minSeqAge", "minSeqLedgerGap", "extraSigners". A minSeqNum keeps a signed transaction valid
   * across the kill switch's bumpSequence. Empty for auth entries and messages.
   */
  preconditions: string[];
  /** Flows were read from a successful simulation (Soroban) rather than statically. */
  simulated: boolean;
  /** Value leaving the owner (fees excluded: the policy adds the owner's fee exposure, ownerFee, as an XLM outflow). */
  outflows: Flow[];
  /** Value reaching the owner. */
  inflows: Flow[];
  allowances: Allowance[];
  /** The root invocation and every invocation in auth trees, with arguments. */
  calls: DecodedCall[];
  /**
   * signatureExpirationLedger of every owner address-credential auth entry the owner would sign;
   * for kind "auth_entry", the entry's own expiration whatever its address.
   */
  authExpirations: number[];
  /** manageData writes; value is base64, null deletes the entry. */
  dataWrites: { name: string; value: string | null }[];
  /** The message (kind === "message"). */
  message: string | null;
  /** Every contract id touched (invocations, events, footprint), sorted and unique. */
  contracts: string[];
  /**
   * False when any value movement from or for the owner could not be decoded with certainty:
   * an outflow or owner approve comes from a contract not verified as a SAC, a token-named event
   * matches neither the SAC nor the SEP-41 shape, an owner-authorized call's arguments cannot be
   * decoded, a Soroban transaction was not simulated, or a classic op with unbounded effects
   * (offers, liquidity pools, claimable balance claims) is present. Inbound SEP-41 transfers do
   * not make it false.
   */
  fullyDecoded: boolean;
  /** Human-readable decoder notes, including every reason fullyDecoded is false. */
  notes: string[];
}
