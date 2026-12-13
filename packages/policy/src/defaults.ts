import { USDC, XLM_SAC } from "@pera/core/constants";
import { PolicySchema, type Policy } from "./schema";

/**
 * Default policy (plan 5.2): nothing runs without asking; USDC 1 per call / 5 per day, XLM 10 / 100;
 * write only to pera's demo contract; pay only the demo resource; no bridge destination.
 * The demo domain is on the list so a visitor's first payment works in the first minute (D3.1).
 */
export function defaultPolicy(opts: { demoContractId?: string | null; demoResourceHost?: string | null } = {}): Policy {
  return PolicySchema.parse({
    version: 1,
    autoTools: [],
    perCall: { [USDC.sac]: "10000000", [XLM_SAC]: "100000000" },
    daily: { [USDC.sac]: "50000000", [XLM_SAC]: "1000000000" },
    writeContracts: opts.demoContractId ? [opts.demoContractId] : [],
    payPayees: [],
    payDomains: opts.demoResourceHost ? [opts.demoResourceHost] : [],
    bridgeDestination: null,
  });
}
