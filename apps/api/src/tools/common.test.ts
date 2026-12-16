import { describe, expect, it } from "vitest";
import { z } from "zod";
import { inputBase } from "./common";

const base = z.object({ ...inputBase });

function issuesOf(input: unknown): string[] {
  const parsed = base.safeParse(input);
  return parsed.success ? [] : parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`);
}

describe("inputBase", () => {
  it("refuses NUL and the other C0 control characters in reason, but keeps tab and line breaks", () => {
    for (const reason of ["a\u0000b", "\u0000", "bell \u0007", "esc \u001b[31mred", "a\u000bb", "a\u000cb", "\u0008x", "unit\u001fsep"]) {
      expect(issuesOf({ reason }), JSON.stringify(reason)).toEqual(["reason: no control characters other than tab and line breaks"]);
    }
    expect(base.parse({ reason: " line one\n\tline two\r\n " })).toEqual({ reason: "line one\n\tline two" });
  });

  it("refuses every C0 control character in client_request_id", () => {
    for (const id of ["req\u0000", "a\tb", "a\nb", "a\rb", "\u001f"]) {
      expect(issuesOf({ reason: "r", client_request_id: id }), JSON.stringify(id)).toEqual(["client_request_id: no control characters"]);
    }
    // Surrounding whitespace is trimmed first, as before.
    expect(base.parse({ reason: "r", client_request_id: " invoice-42\n" })).toEqual({ reason: "r", client_request_id: "invoice-42" });
  });

  it("keeps the advertised JSON Schema of both fields as it was", () => {
    const json = z.toJSONSchema(base, { io: "input", target: "draft-2020-12" }) as { properties: Record<string, Record<string, unknown>> };
    expect(json.properties.reason).toEqual({ type: "string", minLength: 1, maxLength: 280 });
    expect(json.properties.client_request_id).toEqual({ type: "string", minLength: 1, maxLength: 200 });
  });
});
