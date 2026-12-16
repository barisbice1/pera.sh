import pino from "pino";
import { describe, expect, it } from "vitest";
import { REDACT_PATHS } from "./logger";

/** A pino logger with the same redaction as `logger`, writing its JSON lines here. */
function capture(): { log: pino.Logger; lines: Record<string, unknown>[] } {
  const lines: Record<string, unknown>[] = [];
  const log = pino({ base: undefined, redact: { paths: REDACT_PATHS, censor: "[redacted]" } }, { write: (s: string) => lines.push(JSON.parse(s) as Record<string, unknown>) });
  return { log, lines };
}

const FIELDS = ["authorization_private_keys", "authorization_context", "user_jwts", "privateKey", "secret", "token"] as const;

/** One fake value per field, each of the shape it has in the code. */
const secrets = (): Record<(typeof FIELDS)[number], unknown> => ({
  authorization_private_keys: ["fake-authorization-key"],
  authorization_context: { user_jwts: ["fake.jwt.value"], authorization_private_keys: ["fake-authorization-key"] },
  user_jwts: ["fake.jwt.value"],
  privateKey: `0x${"11".repeat(32)}`,
  secret: "pat_fake-secret",
  token: "pat_fake-token",
});

const redactedAll = (): Record<string, string> => Object.fromEntries(FIELDS.map((f) => [f, "[redacted]"]));

describe("logger redaction", () => {
  it("redacts every secret field at the top level", () => {
    const { log, lines } = capture();
    log.info({ ...secrets(), kept: "visible" }, "top level");
    expect(lines[0]).toMatchObject({ ...redactedAll(), kept: "visible" });
  });

  it("redacts every secret field one level down", () => {
    const { log, lines } = capture();
    log.info({ ctx: { ...secrets(), kept: "visible" } }, "one level");
    expect(lines[0]!["ctx"]).toEqual({ ...redactedAll(), kept: "visible" });
  });

  it("redacts every secret field two levels down", () => {
    const { log, lines } = capture();
    log.warn({ err: { request: { ...secrets(), kept: "visible" } } }, "two levels");
    expect(lines[0]!["err"]).toEqual({ request: { ...redactedAll(), kept: "visible" } });
  });

  it("redacts createAgentToken's result logged as it is, and wrapped", () => {
    const { log, lines } = capture();
    const minted = { token: { id: "tok-1", name: "laptop" }, secret: "pat_fake-minted" };
    log.info(minted, "direct");
    log.info({ result: minted }, "wrapped");
    expect(lines[0]).toMatchObject({ token: "[redacted]", secret: "[redacted]" });
    expect(lines[1]!["result"]).toEqual({ token: "[redacted]", secret: "[redacted]" });
    expect(JSON.stringify(lines)).not.toContain("pat_");
  });

  it("keeps redacting the Authorization header and cookies", () => {
    const { log, lines } = capture();
    log.info({ req: { headers: { authorization: "Bearer pat_x", cookie: "privy-token=eyJ", host: "pera.test" } }, headers: { authorization: "Bearer y" }, authorization: "Bearer z" }, "headers");
    expect(lines[0]).toMatchObject({
      req: { headers: { authorization: "[redacted]", cookie: "[redacted]", host: "pera.test" } },
      headers: { authorization: "[redacted]" },
      authorization: "[redacted]",
    });
  });

  it("stops at two levels down, as documented", () => {
    const { log, lines } = capture();
    log.info({ a: { b: { c: { token: "deep" } } } }, "three levels");
    expect(lines[0]!["a"]).toEqual({ b: { c: { token: "deep" } } });
  });
});
