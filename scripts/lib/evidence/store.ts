/**
 * evidence/tx/<hash>.json: the chain's own record of every verified transaction, kept in the repo so
 * the evidence survives a testnet reset and an --offline run can check it again.
 *
 * Stellar files hold Horizon's JSON as served (transaction, operations, effects); a burn adds the
 * Iris response, a grant transaction the rules fetched from each grant_rules_url. Base Sepolia files
 * hold the raw JSON-RPC transaction, receipt and block header. Never the RPC URL: it may carry a key.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { z } from "zod";

const HASH_FILE_RE = /^(?:0x)?[0-9a-f]{64}$/;

/** The fields of a Horizon transaction the checks read; everything else is kept as served. */
export const HorizonTxSchema = z.looseObject({
  hash: z.string(),
  ledger: z.number().int().nonnegative(),
  created_at: z.string(),
  successful: z.boolean(),
  source_account: z.string(),
  /** The envelope as submitted: its hash ties a stored record to its transaction. */
  envelope_xdr: z.string().optional(),
  /** A fee bump: the transaction it wraps, which an entry may name instead. */
  inner_transaction: z.looseObject({ hash: z.string() }).optional(),
});
export type HorizonTx = z.output<typeof HorizonTxSchema>;

const ParamSchema = z.looseObject({ value: z.string(), type: z.string() });
const BalanceChangeSchema = z.looseObject({
  type: z.string(),
  from: z.string().optional(),
  to: z.string().optional(),
  amount: z.string().optional(),
  asset_type: z.string().optional(),
  asset_code: z.string().optional(),
  asset_issuer: z.string().optional(),
});

/** A Horizon operation record; type-specific fields are optional. */
export const HorizonOpSchema = z.looseObject({
  type: z.string(),
  source_account: z.string().optional(),
  to: z.string().optional(),
  from: z.string().optional(),
  account: z.string().optional(),
  into: z.string().optional(),
  name: z.string().optional(),
  value: z.string().nullable().optional(),
  function: z.string().optional(),
  parameters: z.array(ParamSchema).optional(),
  asset_balance_changes: z.array(BalanceChangeSchema).nullable().optional(),
  /** change_trust: the asset, the new limit ("0.0000000" removes the trustline) and the account trusting. */
  asset_code: z.string().optional(),
  asset_issuer: z.string().optional(),
  limit: z.string().optional(),
  trustor: z.string().optional(),
});
export type HorizonOp = z.output<typeof HorizonOpSchema>;

export const HorizonEffectSchema = z.looseObject({
  type: z.string(),
  account: z.string().optional(),
  contract: z.string().optional(),
  amount: z.string().optional(),
});
export type HorizonEffect = z.output<typeof HorizonEffectSchema>;

const FetchedJsonSchema = z.strictObject({ url: z.string(), body: z.unknown() });

export const StoredStellarSchema = z.looseObject({
  network: z.literal("stellar:testnet"),
  transaction: HorizonTxSchema,
  operations: z.array(HorizonOpSchema),
  effects: z.array(HorizonEffectSchema),
  iris: FetchedJsonSchema.optional(),
  /** One copy per grant_rules_url, sorted by URL. */
  grant_rules: z.array(FetchedJsonSchema).optional(),
});
export type StoredStellarTx = z.output<typeof StoredStellarSchema>;

const HexSchema = z.string().regex(/^0x[0-9a-fA-F]*$/);
export const StoredBaseSchema = z.looseObject({
  network: z.literal("base-sepolia"),
  transaction: z.looseObject({ hash: HexSchema, input: HexSchema, to: HexSchema.nullable() }),
  receipt: z.looseObject({ transactionHash: HexSchema, status: HexSchema, blockNumber: HexSchema, logs: z.array(z.looseObject({})) }),
  block: z.strictObject({ number: HexSchema, hash: HexSchema, timestamp: HexSchema }),
});
export type StoredBaseTx = z.output<typeof StoredBaseSchema>;

export interface TxStore {
  /** The stored JSON of a transaction, or null. Throws if the file exists but is not JSON. */
  read(hash: string): unknown;
  /** Writes when the content differs from what is stored. */
  write(hash: string, data: object): void;
}

export const serializeStored = (data: object): string => `${JSON.stringify(data, null, 2)}\n`;

function checkedHash(hash: string): string {
  // Hashes are schema-validated already; this keeps any other string out of the path.
  if (!HASH_FILE_RE.test(hash)) throw new Error(`not a transaction hash: ${JSON.stringify(hash).slice(0, 80)}`);
  return hash;
}

const fileName = (hash: string): string => `${checkedHash(hash)}.json`;

export function createFileStore(dir: string): TxStore {
  return {
    read(hash) {
      const file = path.join(dir, fileName(hash));
      if (!existsSync(file)) return null;
      return JSON.parse(readFileSync(file, "utf8")) as unknown;
    },
    write(hash, data) {
      const file = path.join(dir, fileName(hash));
      const text = serializeStored(data);
      if (existsSync(file) && readFileSync(file, "utf8") === text) return;
      mkdirSync(dir, { recursive: true });
      writeFileSync(file, text);
    },
  };
}

/** In-memory store (tests). `files` maps hash → file text. */
export function createMemoryStore(initial: Record<string, object> = {}): TxStore & { files: Map<string, string>; writes: string[] } {
  const files = new Map(Object.entries(initial).map(([h, d]) => [checkedHash(h), serializeStored(d)]));
  const writes: string[] = [];
  return {
    files,
    writes,
    read(hash) {
      const text = files.get(checkedHash(hash));
      return text === undefined ? null : (JSON.parse(text) as unknown);
    },
    write(hash, data) {
      const text = serializeStored(data);
      if (files.get(checkedHash(hash)) === text) return;
      files.set(hash, text);
      writes.push(hash);
    },
  };
}
