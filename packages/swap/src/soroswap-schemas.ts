import { ContractIdSchema } from "@pera/core";
import { z } from "zod";

/**
 * Response shapes of the Soroswap API, from its OpenAPI document (fixtures/soroswap-openapi-excerpt.json).
 * The spec types `amountOut` as string with a numeric example and `otherAmountThreshold` as number,
 * while the docs say integer strings; both forms are accepted and normalised to base-10 strings.
 * Numbers must be safe integers: anything wider only survives as a string.
 */
export const IntAmountSchema = z
  .union([z.string().regex(/^(0|[1-9][0-9]{0,38})$/), z.number().int().nonnegative()])
  .transform((v) => BigInt(v).toString());

const NumericTextSchema = z.union([z.string(), z.number()]).transform((v) => String(v));

/** "Regular Quote Response" of POST /quote. Unknown fields pass validation untouched; the raw body is kept separately. */
export const SoroswapQuoteSchema = z.object({
  assetIn: z.string(),
  assetOut: z.string(),
  amountIn: IntAmountSchema,
  amountOut: IntAmountSchema,
  /** EXACT_IN: the minimum output after slippage. */
  otherAmountThreshold: IntAmountSchema,
  tradeType: z.enum(["EXACT_IN", "EXACT_OUT"]),
  priceImpactPct: NumericTextSchema.optional(),
  platform: z.enum(["router", "aggregator", "sdex"]),
  rawTrade: z.record(z.string(), z.unknown()),
  routePlan: z
    .array(
      z.object({
        swapInfo: z.object({ protocol: z.string(), path: z.array(z.string()) }),
        percent: NumericTextSchema,
      }),
    )
    .optional(),
  platformFee: z.object({ feeBps: z.number(), feeAmount: NumericTextSchema }).optional(),
  gaslessTrustline: z.string().optional(),
});
export type SoroswapQuoteBody = z.output<typeof SoroswapQuoteSchema>;

/** 200/201 of POST /quote/build. */
export const SoroswapBuildSchema = z.object({
  xdr: z.string().min(1).regex(/^[A-Za-z0-9+/]+={0,2}$/, { error: "expected base64 XDR" }),
});

/** 428 of POST /quote/build: `action` (e.g. CREATE_TRUSTLINE) and the unsigned XDR that resolves it. */
export const SoroswapActionSchema = z.object({
  action: z.string().optional(),
  message: z.union([z.string(), z.array(z.string())]).optional(),
  actionData: z
    .object({
      xdr: z.string().optional(),
      signer: z.string().optional(),
      assetCode: z.string().optional(),
      assetIssuer: z.string().optional(),
    })
    .optional(),
});

/** GET /api/tokens: one entry per network. */
export const SoroswapTokenListSchema = z.array(
  z.object({
    network: z.string(),
    assets: z.array(
      z.object({
        name: z.string().optional(),
        contract: z.string(),
        code: z.string(),
        icon: z.string().optional(),
        decimals: z.number().int().nonnegative(),
        issuer: z.string().optional(),
      }),
    ),
  }),
);

/** GET /api/{network}/{contractName}. */
export const SoroswapContractAddressSchema = z.object({ address: ContractIdSchema });

/** Error bodies: Nest-style `{statusCode, message, error}`, plus `title`/`detail`/`code`/`errorCode` on some routes. */
export const SoroswapErrorSchema = z.object({
  message: z.union([z.string(), z.array(z.string())]).optional(),
  error: z.string().optional(),
  title: z.string().optional(),
  detail: z.string().optional(),
  code: z.string().optional(),
  errorCode: z.union([z.string(), z.number()]).optional(),
});
