import { StrKey } from "@stellar/stellar-sdk";
import type { Allowance, ContractRegistry, DecodedCall, DecodedEffects, Flow } from "@pera/policy";
import type { TokenCallEffect } from "./token-calls";

/** Accumulates what the decoders find; fullyDecoded only ever goes from true to false, with a note. */
export class EffectsCollector {
  readonly outflows: Flow[] = [];
  readonly inflows: Flow[] = [];
  readonly allowances: Allowance[] = [];
  readonly calls: DecodedCall[] = [];
  readonly authExpirations: number[] = [];
  readonly dataWrites: { name: string; value: string | null }[] = [];
  readonly notes: string[] = [];
  fullyDecoded = true;
  private readonly touched = new Set<string>();
  private readonly expected: TokenCallEffect[] = [];

  constructor(
    readonly owner: string,
    readonly registry: ContractRegistry,
  ) {}

  note(text: string): void {
    if (!this.notes.includes(text)) this.notes.push(text);
  }

  /** Records a reason the effects are not certain. */
  uncertain(text: string): void {
    this.fullyDecoded = false;
    this.note(text);
  }

  /** Value leaving the owner must come from a verified SAC, else the effects are not certain. */
  outflow(flow: Flow): void {
    this.outflows.push(flow);
    if (!flow.verifiedSac) this.uncertain(`${flow.amount} of ${flow.asset} would leave the owner through a contract not verified as a Stellar Asset Contract`);
  }

  inflow(flow: Flow): void {
    this.inflows.push(flow);
  }

  allowance(allowance: Allowance): void {
    this.allowances.push(allowance);
    if (!allowance.verifiedSac) this.uncertain(`the owner would approve ${allowance.spender} on ${allowance.asset}, a contract not verified as a Stellar Asset Contract`);
  }

  /** Records a token call's effect read from an auth tree. */
  apply(effect: TokenCallEffect): void {
    if (effect.outflow) this.outflow(effect.outflow);
    else this.allowance(effect.allowance);
  }

  /** Defers an owner-authorized token call until the simulation's events are read (see settleExpected). */
  expect(effect: TokenCallEffect): void {
    this.expected.push(effect);
  }

  /**
   * Every owner-authorized token call must match a flow read from the simulation's events. One
   * that does not is kept as an auth-tree flow and makes the effects uncertain: a signed
   * address-credential entry can be replayed in another transaction that does run the call.
   */
  settleExpected(): void {
    const outflows = [...this.outflows];
    const allowances = [...this.allowances];
    for (const effect of this.expected.splice(0)) {
      if (effect.outflow) {
        const f = effect.outflow;
        const i = outflows.findIndex((o) => o.asset === f.asset && o.amount === f.amount && o.counterparty === f.counterparty);
        if (i >= 0) {
          outflows.splice(i, 1);
          continue;
        }
        this.uncertain(`the owner authorizes moving ${f.amount} of ${f.asset} to ${f.counterparty}, which the simulation's events do not show`);
        this.outflow(f);
      } else {
        const a = effect.allowance;
        const i = allowances.findIndex((o) => o.asset === a.asset && o.amount === a.amount && o.spender === a.spender && o.expirationLedger === a.expirationLedger);
        if (i >= 0) {
          allowances.splice(i, 1);
          continue;
        }
        this.uncertain(`the owner authorizes approving ${a.amount} of ${a.asset} to ${a.spender}, which the simulation's events do not show`);
        this.allowance(a);
      }
    }
  }

  /** Records a contract id as touched; anything that is not a C… strkey is ignored. */
  touch(address: string): void {
    if (StrKey.isValidContract(address)) this.touched.add(address);
  }

  /** The collected part of DecodedEffects. */
  finish(): Pick<DecodedEffects, "outflows" | "inflows" | "allowances" | "calls" | "authExpirations" | "dataWrites" | "contracts" | "fullyDecoded" | "notes"> {
    return {
      outflows: this.outflows,
      inflows: this.inflows,
      allowances: this.allowances,
      calls: this.calls,
      authExpirations: this.authExpirations,
      dataWrites: this.dataWrites,
      contracts: [...this.touched].sort(),
      fullyDecoded: this.fullyDecoded,
      notes: this.notes,
    };
  }
}
