/**
 * A stand-in for apps/relayer in the dev mock: a burned CCTP transfer is "minted" on Base Sepolia once
 * it has waited mintDelayMs on the kit clock, then the API's own bridge job announces it (bridge.minted,
 * the operation's result gains the mint). Nothing is sent anywhere; the mint hash is made up.
 */
import { createHash } from "node:crypto";
import { listBurnedTransfers, markTransferMinted } from "@pera/db";
import type { MockWorld } from "./world";

/** About what a real testnet transfer takes from burn to mint. */
export const DEFAULT_MINT_DELAY_MS = 30_000;

/** A made-up Base Sepolia transaction hash, the same for the same burn. */
export const fakeMintTx = (burnTx: string): string => `0x${createHash("sha256").update(`pera-dev-mock-mint:${burnTx}`).digest("hex")}`;

export interface FakeRelayer {
  /** Mints every burned transfer that has waited long enough; returns how many it minted. */
  tick(): Promise<number>;
}

export function createFakeRelayer(world: Pick<MockWorld, "tc">, mintDelayMs: number = DEFAULT_MINT_DELAY_MS): FakeRelayer {
  const { tc } = world;
  let running: Promise<number> | null = null;

  async function run(): Promise<number> {
    let minted = 0;
    const now = tc.clock.now();
    for (const t of await listBurnedTransfers(tc.db)) {
      // updatedAt is the burn: only the relayer touches a burned row after that.
      if (now - Date.parse(t.updatedAt) < mintDelayMs) continue;
      const done = await markTransferMinted(tc.db, { userId: t.userId, operationId: t.operationId, mintTx: fakeMintTx(t.burnTx ?? t.operationId), now: new Date(now) });
      if (done) minted += 1;
    }
    return minted;
  }

  return {
    tick() {
      // One run at a time: the live timer and /__dev/clock may both ask.
      running ??= run().finally(() => {
        running = null;
      });
      return running;
    },
  };
}
