import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { CallToolResult, Tool } from "@modelcontextprotocol/client";
import { TEST_DB_TIMEOUT_MS } from "@pera/db/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { checkTools, EXPECTED_TOOLS, readResult } from "./lib/smoke/checks";
import { ConfigError, mcpEndpoint, readToken, redactor } from "./lib/smoke/endpoint";
import { startOfflinePera, type OfflinePera } from "./lib/smoke/offline";
import { EXIT, main, parseArgs, UsageError } from "./smoke-mcp";

const here = path.dirname(fileURLToPath(import.meta.url));

function capture(onLine: (line: string) => void = () => {}) {
  const lines: string[] = [];
  return {
    lines,
    out: (line: string) => {
      lines.push(line);
      onLine(line);
    },
    err: (line: string) => lines.push(`[err] ${line}`),
    text: () => lines.join("\n"),
  };
}

// ── arguments, endpoint and token ─────────────────────────────────────────

describe("parseArgs", () => {
  it("defaults: no pay, 600 s timeout, 50 s waits, a plain reason", () => {
    expect(parseArgs([])).toEqual({ help: false, offline: false, reason: "pera smoke test", timeoutSec: 600, waitSec: 50 });
  });

  it("reads --pay, --timeout=, --wait, --reason, --client-request-id and --stdio", () => {
    expect(
      parseArgs(["--pay", "https://demo.example/weather", "--timeout=30", "--wait", "5", "--reason", "try it", "--client-request-id", "abc", "--stdio", "npx -y  pera-mcp@0.1.0"]),
    ).toEqual({
      help: false,
      offline: false,
      pay: "https://demo.example/weather",
      reason: "try it",
      clientRequestId: "abc",
      timeoutSec: 30,
      waitSec: 5,
      stdio: ["npx", "-y", "pera-mcp@0.1.0"],
    });
    expect(parseArgs(["--offline", "-h"])).toMatchObject({ offline: true, help: true });
  });

  it.each([
    [["--nope"], "unknown option --nope"],
    [["stray"], "unexpected argument stray"],
    [["--pay"], "--pay needs a value"],
    [["--pay", "--offline"], "--pay needs a value"],
    [["--pay", "ftp://x.example/a"], "absolute http(s) URL"],
    [["--pay", "not a url"], "absolute http(s) URL"],
    [["--timeout", "0"], "--timeout takes whole seconds from 1 to 1800"],
    [["--timeout", "1801"], "--timeout takes whole seconds from 1 to 1800"],
    [["--wait", "51"], "--wait takes whole seconds from 1 to 50"],
    [["--wait", "1.5"], "--wait takes whole seconds from 1 to 50"],
    [["--client-request-id", "x"], "--client-request-id goes with --pay"],
    [["--offline", "--pay", "https://demo.example/a"], "does not combine with --offline"],
    [["--reason", "r".repeat(281)], "at most 280 characters"],
  ])("refuses %j", (argv, message) => {
    expect(() => parseArgs(argv)).toThrow(UsageError);
    expect(() => parseArgs(argv)).toThrow(message);
  });
});

describe("endpoint and token", () => {
  it("appends /mcp once and keeps https or loopback http", () => {
    expect(mcpEndpoint(undefined).href).toBe("http://localhost:3000/mcp");
    expect(mcpEndpoint("https://api.pera.example/").href).toBe("https://api.pera.example/mcp");
    expect(mcpEndpoint("https://api.pera.example/base/mcp").href).toBe("https://api.pera.example/base/mcp");
    expect(mcpEndpoint("http://127.0.0.1:4000").href).toBe("http://127.0.0.1:4000/mcp");
  });

  it("refuses plain http to another host, credentials, a query and a non-URL", () => {
    for (const bad of ["http://api.pera.example", "https://u:p@api.pera.example", "https://api.pera.example/?x=1", "api.pera.example"]) {
      expect(() => mcpEndpoint(bad)).toThrow(ConfigError);
    }
  });

  it("needs a pat_ token and never echoes it", () => {
    expect(readToken("  pat_abc ")).toBe("pat_abc");
    expect(() => readToken(undefined)).toThrow("PERA_TOKEN is required");
    try {
      readToken("secret-looking-value");
      expect.unreachable();
    } catch (e) {
      expect((e as Error).message).not.toContain("secret-looking-value");
    }
  });

  it("redacts every copy of the token", () => {
    expect(redactor("pat_x1")("a pat_x1 b pat_x1")).toBe("a pat_[redacted] b pat_[redacted]");
    expect(redactor("")("unchanged")).toBe("unchanged");
  });
});

// ── checks on hand-made tool lists ────────────────────────────────────────

const POLICY_HINTS = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true };
const READ_HINTS = { readOnlyHint: true, openWorldHint: true };

function tool(name: string, over: Partial<Tool> = {}): Tool {
  const readOnly = name === "approval_status" || name === "wallet";
  const inputSchema =
    name === "approval_status"
      ? { type: "object" as const, properties: { approval_id: { type: "string" }, operation_id: { type: "string" }, wait_seconds: { type: "integer" } } }
      : readOnly
        ? { type: "object" as const, properties: {} }
        : { type: "object" as const, properties: { reason: { type: "string" } }, required: ["reason"] };
  return { name, inputSchema, outputSchema: { type: "object" }, annotations: readOnly ? READ_HINTS : POLICY_HINTS, ...over } as Tool;
}

const allTools = (): Tool[] => EXPECTED_TOOLS.map((n) => tool(n));

describe("checkTools", () => {
  it("accepts the seven tools with plan 5.8's hints, defaults filled in for read-only tools", () => {
    const report = checkTools(allTools());
    expect(report.problems).toEqual([]);
    expect(report.tools.map((t) => t.name)).toEqual([...EXPECTED_TOOLS]);
    expect(report.tools.every((t) => t.problems.length === 0)).toBe(true);
    expect(report.tools.find((t) => t.name === "wallet")?.hints).toBe("readOnly=true destructive=true (default) idempotent=false (default) openWorld=true");
  });

  it("names missing, unexpected and repeated tools", () => {
    const tools = [...allTools().filter((t) => t.name !== "wallet"), tool("transfer"), tool("pay")];
    expect(checkTools(tools).problems).toEqual(["missing: wallet", "unexpected: transfer", "listed more than once: pay"]);
  });

  it("flags wrong or left-out hints, a missing outputSchema and an optional reason", () => {
    const tools = allTools().map((t) => {
      if (t.name === "wallet") return tool("wallet", { annotations: { readOnlyHint: false, openWorldHint: true } });
      if (t.name === "sign") return tool("sign", { annotations: { readOnlyHint: false } });
      if (t.name === "pay") return tool("pay", { outputSchema: undefined });
      if (t.name === "swap") return tool("swap", { inputSchema: { type: "object", properties: { reason: { type: "string" } } } });
      if (t.name === "write") return tool("write", { annotations: { ...POLICY_HINTS, destructiveHint: false } });
      return t;
    });
    const byName = Object.fromEntries(checkTools(tools).tools.map((t) => [t.name, t.problems]));
    expect(byName.wallet).toEqual(["readOnlyHint is false, expected true"]);
    expect(byName.write).toEqual(["destructiveHint is false, expected true"]);
    // Hints left out take the spec's defaults: destructive true, idempotent false, open world true.
    expect(byName.sign).toEqual([]);
    expect(byName.pay).toEqual([expect.stringContaining("no outputSchema")]);
    expect(byName.swap).toEqual([expect.stringContaining("does not require reason")]);
  });

  it("accepts reason required on every branch of a union input", () => {
    const union = { type: "object" as const, anyOf: [{ required: ["reason", "xdr"] }, { required: ["reason", "message"] }] };
    const tools = allTools().map((t) => (t.name === "sign" ? tool("sign", { inputSchema: union }) : t));
    expect(checkTools(tools).tools.find((t) => t.name === "sign")?.problems).toEqual([]);
    const half = { type: "object" as const, anyOf: [{ required: ["reason"] }, { required: ["message"] }] };
    const bad = allTools().map((t) => (t.name === "sign" ? tool("sign", { inputSchema: half }) : t));
    expect(checkTools(bad).tools.find((t) => t.name === "sign")?.problems).toEqual([expect.stringContaining("does not require reason")]);
  });
});

describe("readResult", () => {
  const ok = { status: "denied", operation_id: "op", tool: "pay", rule: "r", reason: "no" };

  it("takes structuredContent when the text holds the same JSON", () => {
    const r: CallToolResult = { content: [{ type: "text", text: JSON.stringify(ok) }], structuredContent: ok, isError: true };
    expect(readResult(r)).toEqual({ value: ok, isError: true, problems: [] });
  });

  it("flags text that differs from structuredContent, and a success without structuredContent", () => {
    expect(readResult({ content: [{ type: "text", text: "{}" }], structuredContent: ok }).problems).toEqual(["the text content differs from structuredContent"]);
    expect(readResult({ content: [{ type: "text", text: JSON.stringify(ok) }] }).problems).toEqual(["no structuredContent"]);
  });

  it("reads pera's own error from the text of an isError result", () => {
    const error = { error: { code: "invalid_request", message: "url: bad" } };
    expect(readResult({ content: [{ type: "text", text: JSON.stringify(error) }], isError: true })).toEqual({ value: error, isError: true, problems: [] });
  });
});

// ── against pera's API over the offline test kit ──────────────────────────

describe("smoke-mcp against the offline API", () => {
  let pera: OfflinePera;

  beforeAll(async () => {
    pera = await startOfflinePera({ pay: true });
  }, TEST_DB_TIMEOUT_MS);
  afterAll(async () => pera?.close(), TEST_DB_TIMEOUT_MS);

  /** The rate limiter's window runs on the test clock, which stands still: one token per run. */
  async function envWithFreshToken(): Promise<{ env: Record<string, string>; token: string }> {
    const { token } = await pera.tc.createAgent(pera.owner.userId);
    return { env: { PERA_API_URL: pera.apiUrl, PERA_TOKEN: token }, token };
  }

  const approvalIdIn = (line: string): string | null => /pending_approval: approval (\S+),/.exec(line)?.[1] ?? null;

  it("passes: the seven tools with their annotations, then wallet; the token is never printed", async () => {
    const { env, token } = await envWithFreshToken();
    const io = capture();
    const code = await main([], { env, out: io.out, err: io.err });
    expect(code, io.text()).toBe(EXIT.ok);
    const text = io.text();
    expect(text).toContain("[1] connect: pera ");
    expect(text).toContain("[2] tools/list: 7 tools");
    for (const name of EXPECTED_TOOLS) expect(io.lines.some((l) => l.trim().startsWith(name) && l.endsWith("ok"))).toBe(true);
    expect(text).toContain(`[3] wallet: ${pera.owner.wallet.address} on stellar:testnet, account exists`);
    expect(text).toContain("mode ask");
    expect(text).toContain("PASS (exit 0)");
    expect(text).not.toContain(token);
  });

  it("exit 1 without a usable token or URL; nothing is sent", async () => {
    for (const env of [{ PERA_API_URL: pera.apiUrl }, { PERA_API_URL: pera.apiUrl, PERA_TOKEN: "not-a-pat" }, { PERA_API_URL: "http://pera.example", PERA_TOKEN: "pat_x" }]) {
      const io = capture();
      expect(await main([], { env, out: io.out, err: io.err })).toBe(EXIT.usage);
      expect(io.text()).not.toContain("not-a-pat");
    }
  });

  it("exit 2 when pera refuses the token, without printing it", async () => {
    const io = capture();
    const token = "pat_smoke_unknown_token";
    const code = await main([], { env: { PERA_API_URL: pera.apiUrl, PERA_TOKEN: token }, out: io.out, err: io.err });
    expect(code).toBe(EXIT.check);
    expect(io.text()).toContain("[1] connect: FAIL: pera refused PERA_TOKEN (HTTP 401)");
    expect(io.text()).toContain("FAIL (exit 2)");
    expect(io.text()).not.toContain(token);
  });

  it("exit 2 when nothing answers", async () => {
    const io = capture();
    const code = await main([], { env: { PERA_API_URL: "http://127.0.0.1:1", PERA_TOKEN: "pat_x" }, out: io.out, err: io.err });
    expect(code).toBe(EXIT.check);
    expect(io.text()).toContain("[1] connect: FAIL");
  });

  it("pay in ask mode: follows the card with approval_status until the owner rejects it (exit 3)", async () => {
    const { env } = await envWithFreshToken();
    let decided: Promise<void> | null = null;
    let decideError: unknown;
    const io = capture((line) => {
      const id = approvalIdIn(line);
      if (id && !decided) {
        decided = pera.services.approvals.reject(pera.owner.userId, id).then(
          () => undefined,
          (e: unknown) => void (decideError = e),
        );
      }
    });
    const code = await main(["--pay", pera.payUrl!, "--wait", "5", "--timeout", "20"], { env, out: io.out, err: io.err });
    await decided;
    expect(decideError).toBeUndefined();
    expect(code, io.text()).toBe(EXIT.unpaid);
    const text = io.text();
    expect(text).toMatch(/\[4\] pay http:\/\/demo\.pera\.test:\d+\/weather\?city=Ankara \(client_request_id smoke-/);
    expect(text).toContain("the owner approves at ");
    expect(text).toMatch(/\[5\] approval_status approval \S+, wait_seconds 5/);
    expect(text).toContain("rejected by the owner");
    expect(text).toContain("NOT PAID (exit 3)");
  }, 60_000);

  it("pay: stops at --timeout while the card is still open (exit 4)", async () => {
    const { env } = await envWithFreshToken();
    const io = capture();
    const code = await main(["--pay", pera.payUrl!, "--timeout", "1"], { env, out: io.out, err: io.err });
    expect(code, io.text()).toBe(EXIT.unsettled);
    expect(io.text()).toMatch(/\[5\] approval_status approval \S+, wait_seconds 1/);
    expect(io.text()).toContain("waiting: the card is pending");
    expect(io.text()).toContain("still waiting after 1 s: not settled");
    expect(io.text()).toContain("NOT SETTLED (exit 4)");
  }, 30_000);

  it("pay: follows the card the owner approves and signs to succeeded (exit 0)", async () => {
    const { env } = await envWithFreshToken();
    let decided: Promise<void> | null = null;
    const approve = async (id: string): Promise<void> => {
      const { userId } = pera.owner;
      let view = (await pera.services.approvals.prepare(userId, id)).approval;
      for (let i = 0; i < 5 && view.status === "awaiting_signature"; i++) {
        view = await pera.services.approvals.submitSignatures(
          userId,
          id,
          view.signingRequests.map((r) => pera.owner.sign(r.hashHex)),
        );
      }
    };
    let decideError: unknown;
    const io = capture((line) => {
      const id = approvalIdIn(line);
      if (id && !decided) decided = approve(id).catch((e: unknown) => void (decideError = e));
    });
    const code = await main(["--pay", pera.payUrl!, "--wait", "5", "--timeout", "20", "--reason", "smoke: weather"], { env, out: io.out, err: io.err });
    await decided;
    expect(decideError).toBeUndefined();
    expect(code, io.text()).toBe(EXIT.ok);
    expect(io.text()).toContain("succeeded (ask): tx ");
    expect(io.text()).toContain("the resource answered HTTP 200");
    expect(io.text()).toContain("PASS (exit 0): connect, tools/list, wallet and pay");
  }, 60_000);

  it("--stdio: the same checks through pera-mcp (apps/mcp source) run in an empty directory", async () => {
    const { env, token } = await envWithFreshToken();
    const loader = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;
    const entry = path.resolve(here, "../apps/mcp/src/index.ts");
    const io = capture();
    const code = await main(["--stdio", `${process.execPath} --import ${loader} ${entry}`], { env, out: io.out, err: io.err });
    expect(code, io.text()).toBe(EXIT.ok);
    expect(io.text()).toContain(", through stdio: ");
    // pera-mcp answers as "pera" with its own version and forwards pera's tools untouched.
    expect(io.text()).toMatch(/\[1\] connect: pera \d+\.\d+\.\d+/);
    expect(io.text()).toContain("[2] tools/list: 7 tools");
    expect(io.text()).toContain("PASS (exit 0)");
    expect(io.text()).not.toContain(token);
  }, 60_000);
});
