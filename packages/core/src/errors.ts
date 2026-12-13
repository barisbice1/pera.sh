/**
 * Base error for every pera package. `code` is a stable, machine-readable snake_case identifier;
 * `message` is for humans; `details` must never contain secrets or tokens.
 */
export class PeraError extends Error {
  readonly code: string;
  readonly details: Record<string, unknown> | undefined;

  constructor(code: string, message: string, opts: { cause?: unknown; details?: Record<string, unknown> } = {}) {
    super(message, opts.cause === undefined ? undefined : { cause: opts.cause });
    this.name = "PeraError";
    this.code = code;
    this.details = opts.details;
  }
}

export const isPeraError = (e: unknown): e is PeraError => e instanceof PeraError;

/** Message of any thrown value, without assuming it is an Error. */
export function errorMessage(e: unknown): string {
  if (e instanceof Error) return e.message;
  if (typeof e === "string") return e;
  try {
    return JSON.stringify(e);
  } catch {
    return String(e);
  }
}
