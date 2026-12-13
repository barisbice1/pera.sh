// Contract specs from chain (plan 5.4 write): what contractArgsFromJson converts arguments with.
import { contract } from "@stellar/stellar-sdk";
import { NETWORK_PASSPHRASE } from "@pera/core";
import { PeraError, errorMessage } from "@pera/core/errors";
import { assertContractId } from "../pure/validate";
import { getRpc, stellarEndpoints } from "./clients";

/**
 * The contract's spec, fetched the SDK 17.5 way (contract.Client.from): the embedded SAC spec for
 * Stellar Asset Contracts, otherwise the contractspecv0 section of its Wasm. Not cached: a contract
 * can be upgraded to new Wasm.
 */
export async function fetchContractSpec(contractId: string): Promise<contract.Spec> {
  assertContractId(contractId, "contractId");
  try {
    const client = await contract.Client.from({
      contractId,
      networkPassphrase: NETWORK_PASSPHRASE,
      rpcUrl: stellarEndpoints().rpcUrl,
      server: getRpc(),
    });
    return client.spec;
  } catch (e) {
    throw new PeraError("contract_spec_unavailable", `cannot load the spec of ${contractId}: ${errorMessage(e)}`, {
      cause: e,
      details: { contractId },
    });
  }
}
