/**
 * @stellar/stellar-sdk for the caps, pay, decoder and access cases. The package pins the version
 * @pera/stellar uses (17.5.0), so pnpm links one copy, and a simulation parsed here is one the effects
 * decoder reads. assertSharedSdk() checks only that this module and @pera/stellar load one instance.
 * That @x402/stellar uses the same copy too (so Config.setAllowHttp reaches the x402 client) rests on
 * the lockfile, which holds one @stellar/stellar-sdk@17.5.0; no check here would notice a second copy.
 */
import { OWNER, addr } from "@pera/stellar/testing";
import { xdr } from "@stellar/stellar-sdk";

export * from "@stellar/stellar-sdk";

/** Throws unless XDR values built by @pera/stellar are instances of this module's classes (one SDK in the process). */
export function assertSharedSdk(): void {
  if (!(addr(OWNER) instanceof xdr.ScVal)) {
    throw new Error("b2-sdk: this @stellar/stellar-sdk is not the instance @pera/stellar loads; global Config and XDR classes would not be shared");
  }
}
