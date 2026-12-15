import { randomUUID } from "node:crypto";
import type { DbOrTx, Row } from "../client";
import { first, iso, isoOrNull, str, strOrNull, timeParam } from "../rows";

/**
 * An EVM address the owner registers for bridging (D2.5, D1.8g). The API builds a pera:-prefixed message,
 * the owner signs it with SEP-53 in the browser, and only a confirmed row may become the policy's
 * bridgeDestination.
 */
export interface BridgeDestination {
  id: string;
  userId: string;
  /** Lower-case, 0x-prefixed. */
  evmAddress: string;
  message: string;
  signature: string | null;
  createdAt: string;
  confirmedAt: string | null;
}

const toDestination = (r: Row): BridgeDestination => ({
  id: str(r.id),
  userId: str(r.user_id),
  evmAddress: str(r.evm_address),
  message: str(r.message),
  signature: strOrNull(r.signature),
  createdAt: iso(r.created_at),
  confirmedAt: isoOrNull(r.confirmed_at),
});

/**
 * Stores the message the owner is about to sign. The address is lower-cased; the message must start with "pera:".
 * The same statement deletes this user's older unconfirmed messages for the address: only the newest can
 * be confirmed, so they are dead rows, and with one pending row per address "newest" never depends on
 * two rows sharing a timestamp. Confirmed rows are kept.
 */
export async function createBridgeDestination(
  db: DbOrTx,
  p: { userId: string; evmAddress: string; message: string; now?: Date },
): Promise<BridgeDestination> {
  const row = await first(
    db,
    `with superseded as (
       delete from bridge_destinations where user_id = $2 and evm_address = $3 and confirmed_at is null
     )
     insert into bridge_destinations (id, user_id, evm_address, message, created_at) values ($1, $2, $3, $4, $5) returning *`,
    [randomUUID(), p.userId, p.evmAddress.toLowerCase(), p.message, timeParam(p.now ?? new Date())],
    toDestination,
  );
  return row!;
}

/** The newest unconfirmed registration of `evmAddress`; the API verifies the signature against its message. */
export const getPendingBridgeDestination = async (db: DbOrTx, userId: string, evmAddress: string): Promise<BridgeDestination | null> =>
  first(
    db,
    `select * from bridge_destinations where user_id = $1 and evm_address = $2 and confirmed_at is null
     order by created_at desc, id desc limit 1`,
    [userId, evmAddress.toLowerCase()],
    toDestination,
  );

/** Stores the verified SEP-53 signature. Null when the row is not this user's or is already confirmed. */
export const confirmBridgeDestination = async (
  db: DbOrTx,
  p: { id: string; userId: string; signature: string; now?: Date },
): Promise<BridgeDestination | null> =>
  first(
    db,
    `update bridge_destinations set signature = $3, confirmed_at = $4
     where id = $1 and user_id = $2 and confirmed_at is null returning *`,
    [p.id, p.userId, p.signature, timeParam(p.now ?? new Date())],
    toDestination,
  );

/** The registered bridge destination: the most recently confirmed one. */
export const getConfirmedBridgeDestination = async (db: DbOrTx, userId: string): Promise<BridgeDestination | null> =>
  first(
    db,
    `select * from bridge_destinations where user_id = $1 and confirmed_at is not null
     order by confirmed_at desc, id desc limit 1`,
    [userId],
    toDestination,
  );
