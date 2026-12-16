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

  it("refuses DEL and the C1 control characters in reason too", () => {
    // DEL, NEL (a line break to terminals, not trimmed as whitespace), CSI, and both ends of C1.
    for (const reason of ["del \u007f", "a\u0085b", "line\u0085", "csi \u009b31mred", "\u0080x", "x\u009f"]) {
      expect(issuesOf({ reason }), JSON.stringify(reason)).toEqual(["reason: no control characters other than tab and line breaks"]);
    }
    // Next to C1, letters such as "é" (U+00E9) and the no-break space (U+00A0) are text.
    expect(base.parse({ reason: "café bill" })).toEqual({ reason: "café bill" });
  });

  it("refuses every control character in client_request_id: C0, DEL and C1", () => {
    for (const id of ["req\u0000", "a\tb", "a\nb", "a\rb", "\u001f", "req\u007f", "a\u0085b", "a\u009bb"]) {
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
