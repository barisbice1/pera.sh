import { z } from "zod";

/**
 * Control characters (C0, DEL and C1: all of \p{Cc}) except tab, LF and CR: refused in text (reasons,
 * messages). C1 holds escape introducers (CSI) and a line break (NEL) for terminals and logs.
 */
export const TEXT_CONTROL_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/;
/** Every control character (C0, DEL and C1): refused in ids and field names. */
export const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/;

/**
 * reason (shown on the card, plan 5.3 step 1) and the optional idempotency key every tool takes. Neither
 * may carry NUL (Postgres text cannot hold it) or another control character; reason keeps tab and line breaks.
 */
export const inputBase = {
  reason: z
    .string()
    .trim()
    .min(1, { error: "reason is required: say why, it is shown to the owner" })
    .max(280, { error: "reason is at most 280 characters" })
    .refine((s) => !TEXT_CONTROL_CHARS.test(s), { error: "no control characters other than tab and line breaks" }),
  client_request_id: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .refine((s) => !CONTROL_CHARS.test(s), { error: "no control characters" })
    .optional(),
};

/** Base-10 decimal amount with at most 7 places, e.g. "1.5" (USDC, XLM). */
export const decimalAmount = z
  .string()
  .trim()
  .regex(/^(0|[1-9]\d{0,15})(\.\d{1,7})?$/, { error: "amount: a decimal number with at most 7 places, e.g. \"1.5\"" });
