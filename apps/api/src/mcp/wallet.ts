/**
 * The wallet tool (plan 5.4): what an assistant should know before it calls anything. The owner's
 * address, balances, the policy in plain numbers, the grant, and whether this assistant's token can
 * run tools without asking right now (ask mode or auto mode). Read-only: no operation row, no policy
 * evaluation, nothing signed.
 *
 * Balances are XLM, Circle's testnet USDC and, when SOROSWAP_USDC_ID is set (loaded at deploy time like
 * the other Soroswap ids, plan 5.4), Soroswap's own test USDC. That one is a SEP-41 token, not a Stellar
 * asset: Horizon never lists it, so its balance(id) is read from the token contract
 * (ctx.stellar.balances with `tokens`).
 */
import { formatDecimal, fromStroops, isPeraError, STELLAR_NETWORK, stellarAccountUrl, USDC } from "@pera/core";
import { TOOLS, type Tool } from "@pera/core/types";
import { assetLabel, type Policy } from "@pera/policy";
import type { Balances } from "@pera/stellar";
import { z } from "zod";
import type { AppContext } from "../context";
import { loadOwner, loadPolicy } from "../services/loaders";
import type { GrantView, Services } from "../services/types";
import type { AgentCaller } from "../tools/types";

/** How the wallet names Soroswap's test token: its list calls it USDC, but it is not Circle's USDC. */
export const SOROSWAP_TEST_TOKEN_LABEL = "Soroswap test USDC";

const ToolName = z.enum(TOOLS);

const BalanceSchema = z.object({
  asset: z.string().describe(`XLM, USDC (Circle's testnet USDC) or "${SOROSWAP_TEST_TOKEN_LABEL}".`),
  kind: z.enum(["native", "classic", "token"]).describe("native XLM, a classic Stellar asset, or a SEP-41 token contract."),
  contract_id: z.string().describe("The asset's contract id on testnet; swap takes it for tokens other than XLM and USDC."),
  issuer: z.string().optional(),
  amount: z.string().nullable().describe("Decimal amount, e.g. \"12.5\"; null when it could not be read."),
  stroops: z.string().nullable().describe("The same amount in smallest units (7 decimals for all three)."),
  decimals: z.number().int(),
  trustline: z.boolean().optional().describe("Classic assets only: false means the account cannot hold or receive it yet."),
});

const CapSchema = z.object({
  asset: z.string(),
  contract_id: z.string(),
  per_call: z.string().nullable().describe("Most one call may move, as a decimal."),
  daily: z.string().nullable().describe("Most all calls may move in any 24 hours, as a decimal."),
});

/** structuredContent of the wallet tool. */
export const WalletViewSchema = z.object({
  address: z.string().describe("The owner's Stellar account (G…)."),
  network: z.literal(STELLAR_NETWORK),
  explorer: z.string(),
  account_exists: z.boolean().nullable().describe("false until the account is funded on testnet; null when it could not be read."),
  balances: z.array(BalanceSchema).nullable().describe("null when the network could not be read; see notes."),
  policy: z.object({
    auto_tools: z.array(ToolName).describe("Tools the owner allows to run without asking, inside an active grant only."),
    caps: z.array(CapSchema),
    write_contracts: z.array(z.string()).describe("Contracts write may call."),
    pay_domains: z.array(z.string()).describe("Hosts pay may pay."),
    pay_payees: z.array(z.string()).describe("Stellar accounts pay may pay."),
    bridge_destination: z.string().nullable().describe("The only EVM address (Base Sepolia) bridge may send to; null until the owner registers one."),
  }),
  grant: z
    .object({
      id: z.string(),
      status: z.enum(["draft", "recorded", "active", "ended"]),
      end_reason: z.string().nullable(),
      expires_at: z.string(),
      auto_tools: z.array(ToolName),
      includes_this_token: z.boolean().describe("Whether the grant names the token this assistant uses."),
    })
    .nullable(),
  mode: z.enum(["ask", "auto"]).describe("auto when at least one tool can run without asking for this token right now."),
  runs_without_asking: z.array(ToolName).describe("Tools that can run without the owner for this token while each call stays inside the grant's rules; any other call asks."),
  mode_reason: z.string(),
  notes: z.array(z.string()),
});

export type WalletView = z.infer<typeof WalletViewSchema>;
type WalletBalance = z.infer<typeof BalanceSchema>;

interface TestToken {
  contract: string;
  decimals: number;
}

/** Soroswap's test USDC from env (never from the Soroswap API at request time); its list gives 7 decimals. */
function soroswapTestToken(ctx: AppContext): TestToken | null {
  const id = ctx.env.SOROSWAP_USDC_ID;
  if (!id || id === ctx.registry.usdcSac) return null;
  return { contract: id, decimals: 7 };
}

function listBalances(ctx: AppContext, b: Balances, testToken: TestToken | null): WalletBalance[] {
  const usdcLine = b.classic.find((c) => c.asset === ctx.registry.usdcSac);
  const usdcStroops = usdcLine?.amount ?? "0";
  const out: WalletBalance[] = [
    { asset: "XLM", kind: "native", contract_id: ctx.registry.xlmSac, amount: fromStroops(b.xlm), stroops: b.xlm, decimals: 7 },
    {
      asset: USDC.code,
      kind: "classic",
      contract_id: ctx.registry.usdcSac,
      issuer: USDC.issuer,
      amount: fromStroops(usdcStroops),
      stroops: usdcStroops,
      decimals: USDC.decimals,
      trustline: usdcLine !== undefined,
    },
  ];
  if (testToken) {
    const read = b.tokens.find((t) => t.contract === testToken.contract);
    const decimals = read?.decimals ?? testToken.decimals;
    const units = read?.amount ?? null;
    out.push({
      asset: SOROSWAP_TEST_TOKEN_LABEL,
      kind: "token",
      contract_id: testToken.contract,
      amount: units === null ? null : formatDecimal(units, decimals),
      stroops: units,
      decimals,
    });
  }
  return out;
}

function policyCaps(ctx: AppContext, policy: Policy, testToken: TestToken | null): WalletView["policy"]["caps"] {
  const label = (id: string): string => (testToken && id === testToken.contract ? SOROSWAP_TEST_TOKEN_LABEL : assetLabel(id, ctx.registry));
  const rank = (id: string): number => (id === ctx.registry.xlmSac ? 0 : id === ctx.registry.usdcSac ? 1 : 2);
  const ids = [...new Set([...Object.keys(policy.perCall), ...Object.keys(policy.daily)])];
  ids.sort((a, b) => rank(a) - rank(b) || label(a).localeCompare(label(b)));
  return ids.map((id) => {
    const perCall = policy.perCall[id];
    const daily = policy.daily[id];
    return {
      asset: label(id),
      contract_id: id,
      per_call: perCall === undefined ? null : fromStroops(perCall),
      daily: daily === undefined ? null : fromStroops(daily),
    };
  });
}

/**
 * Ask or auto for this token, with the same grant conditions evaluate() checks first (plan 5.2 rule 4
 * a-c, f, g): an active, unexpired grant naming the token, and tools auto in both the policy and the
 * grant. Everything else a call must satisfy (caps, allowlists, the on-chain record) is per call.
 */
function modeFor(ctx: AppContext, caller: AgentCaller, policy: Policy, grant: GrantView | null): Pick<WalletView, "mode" | "runs_without_asking" | "mode_reason"> {
  const ask = (mode_reason: string) => ({ mode: "ask" as const, runs_without_asking: [], mode_reason });
  if (!grant) return ask("No grant: every call waits for the owner's approval.");
  if (grant.status !== "active") {
    const why = grant.status === "ended" ? `The latest grant ended${grant.endReason ? ` (${grant.endReason})` : ""}` : `The latest grant is ${grant.status}, not active`;
    return ask(`${why}: every call waits for the owner's approval.`);
  }
  const expiresAt = grant.rules.expiresAt;
  if (!(Date.parse(expiresAt) > ctx.clock.now())) return ask(`The grant expired at ${expiresAt}: every call waits for the owner's approval.`);
  const token = caller.tokenHash.toLowerCase();
  if (!grant.rules.agentTokenHashes.some((h) => h.toLowerCase() === token)) {
    return ask("The active grant does not name this assistant's token: every call waits for the owner's approval.");
  }
  const tools = policy.autoTools.filter((t: Tool) => grant.rules.autoTools.includes(t));
  if (tools.length === 0) return ask("The active grant names this token, but no tool is auto in both the policy and the grant: every call asks.");
  return {
    mode: "auto",
    runs_without_asking: tools,
    mode_reason: `Until ${expiresAt}, ${tools.join(", ")} can run without asking while each call stays inside the grant's rules (caps, allowlists); anything else asks the owner.`,
  };
}

function grantSummary(caller: AgentCaller, grant: GrantView | null): WalletView["grant"] {
  if (!grant) return null;
  const token = caller.tokenHash.toLowerCase();
  return {
    id: grant.id,
    status: grant.status,
    end_reason: grant.endReason,
    expires_at: grant.rules.expiresAt,
    auto_tools: grant.rules.autoTools,
    includes_this_token: grant.rules.agentTokenHashes.some((h) => h.toLowerCase() === token),
  };
}

/** Builds the wallet view for the caller's own user. Throws PeraError("wallet_missing") before bootstrap. */
export async function readWallet(ctx: AppContext, services: Services, caller: AgentCaller): Promise<WalletView> {
  const owner = await loadOwner(ctx, caller.userId);
  const testToken = soroswapTestToken(ctx);
  // The chain read never rejects here: a network failure becomes a note, not a failed tool call.
  const chainRead = ctx.stellar.balances(owner.address, testToken ? { tokens: [testToken.contract] } : {}).then(
    (b) => ({ ok: true as const, b }),
    (err: unknown) => ({ ok: false as const, err }),
  );
  const [policy, grant, read] = await Promise.all([loadPolicy(ctx, caller.userId), services.grants.current(caller.userId), chainRead]);

  const notes: string[] = [];
  let balances: WalletBalance[] | null = null;
  let accountExists: boolean | null = null;
  if (read.ok) {
    accountExists = read.b.exists;
    balances = listBalances(ctx, read.b, testToken);
    if (!read.b.exists) notes.push("The account does not exist on testnet yet: the owner funds it from the dashboard.");
    else if (balances.some((x) => x.kind === "token" && x.amount === null)) {
      notes.push(`The ${SOROSWAP_TEST_TOKEN_LABEL} balance could not be read from its contract right now.`);
    }
  } else {
    notes.push(`Balances are unavailable right now (${isPeraError(read.err) ? read.err.code : "network error"}).`);
  }

  return {
    address: owner.address,
    network: STELLAR_NETWORK,
    explorer: stellarAccountUrl(owner.address),
    account_exists: accountExists,
    balances,
    policy: {
      auto_tools: policy.autoTools,
      caps: policyCaps(ctx, policy, testToken),
      write_contracts: policy.writeContracts,
      pay_domains: policy.payDomains,
      pay_payees: policy.payPayees,
      bridge_destination: policy.bridgeDestination,
    },
    grant: grantSummary(caller, grant),
    ...modeFor(ctx, caller, policy, grant),
    notes,
  };
}
