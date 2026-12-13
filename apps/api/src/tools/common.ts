import { z } from "zod";

/** reason (shown on the card, plan 5.3 step 1) and the optional idempotency key every tool takes. */
export const inputBase = {
  reason: z
    .string()
    .trim()
    .min(1, { error: "reason is required: say why, it is shown to the owner" })
    .max(280, { error: "reason is at most 280 characters" }),
  client_request_id: z.string().trim().min(1).max(200).optional(),
};

/** Base-10 decimal amount with at most 7 places, e.g. "1.5" (USDC, XLM). */
export const decimalAmount = z
  .string()
  .trim()
  .regex(/^(0|[1-9]\d{0,15})(\.\d{1,7})?$/, { error: "amount: a decimal number with at most 7 places, e.g. \"1.5\"" });
