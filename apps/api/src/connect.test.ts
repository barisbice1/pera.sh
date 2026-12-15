import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { connectionCommands, HERMES_CONFIG_PATH, HERMES_ENV_PATH, MCP_NPM_PACKAGE, MCP_NPM_VERSION, shellQuote, tryPrompt } from "./connect";

const TOKEN = "pat_Ab3-dEf_9xYz";
const API = "http://localhost:3000";

/** Runs `command` in a POSIX shell with `claude` defined to print each argument on its own line. */
function argvOf(command: string): string[] {
  const out = execFileSync("/bin/sh", ["-c", `claude() { for a in "$@"; do printf '%s\\0' "$a"; done; }; ${command}`], { encoding: "utf8" });
  return out.split("\0").slice(0, -1);
}

/** What a POSIX shell makes of one quoted word. */
function shellWord(arg: string): string {
  return execFileSync("/bin/sh", ["-c", `printf '%s' ${shellQuote(arg)}`], { encoding: "utf8" });
}

describe("connectionCommands", () => {
  const c = connectionCommands({ publicApiUrl: API, token: TOKEN });

  it("pins the npm package the stdio commands run", () => {
    expect(MCP_NPM_PACKAGE).toBe("pera-mcp");
    expect(MCP_NPM_VERSION).toBe("0.1.0");
  });

  it("builds the Claude Code HTTP command with the token in a header, never in the URL", () => {
    expect(c.mcpUrl).toBe(`${API}/mcp`);
    expect(c.claudeCode.http).toBe(`claude mcp add --transport http --scope user pera ${API}/mcp --header "Authorization: Bearer ${TOKEN}"`);
    expect(argvOf(c.claudeCode.http)).toEqual(["mcp", "add", "--transport", "http", "--scope", "user", "pera", `${API}/mcp`, "--header", `Authorization: Bearer ${TOKEN}`]);
  });

  it("builds the Claude Code stdio command with the token in the environment", () => {
    expect(c.claudeCode.stdio).toBe(
      `claude mcp add --transport stdio --env PERA_TOKEN=${TOKEN} --env PERA_API_URL=${API} --scope user pera -- npx -y pera-mcp@0.1.0`,
    );
    // The server name comes after --scope, so the variadic --env never swallows it.
    expect(argvOf(c.claudeCode.stdio)).toEqual([
      "mcp",
      "add",
      "--transport",
      "stdio",
      "--env",
      `PERA_TOKEN=${TOKEN}`,
      "--env",
      `PERA_API_URL=${API}`,
      "--scope",
      "user",
      "pera",
      "--",
      "npx",
      "-y",
      "pera-mcp@0.1.0",
    ]);
  });

  it("writes the Hermes config with an environment reference instead of the token", () => {
    expect(c.hermes.configPath).toBe(HERMES_CONFIG_PATH);
    expect(c.hermes.config).toBe(
      [
        "mcp_servers:",
        "  pera:",
        `    url: "${API}/mcp"`,
        "    headers:",
        '      Authorization: "Bearer ${PERA_TOKEN}"',
        "    timeout: 300",
        "    connect_timeout: 30",
        "",
      ].join("\n"),
    );
    expect(c.hermes.config).not.toContain(TOKEN);
    expect(c.hermes.envPath).toBe(HERMES_ENV_PATH);
    expect(c.hermes.env).toBe(`PERA_TOKEN=${TOKEN}`);
  });

  it("gives generic HTTP and stdio entries for other MCP clients", () => {
    expect(c.generic).toEqual({
      http: { url: `${API}/mcp`, headers: { Authorization: `Bearer ${TOKEN}` } },
      stdio: { command: "npx", args: ["-y", "pera-mcp@0.1.0"], env: { PERA_TOKEN: TOKEN, PERA_API_URL: API } },
    });
  });

  it("strips trailing slashes and keeps a path prefix of the public URL", () => {
    expect(connectionCommands({ publicApiUrl: "https://api.pera.sh/", token: TOKEN }).mcpUrl).toBe("https://api.pera.sh/mcp");
    const prefixed = connectionCommands({ publicApiUrl: "https://example.com/pera//", token: TOKEN });
    expect(prefixed.mcpUrl).toBe("https://example.com/pera/mcp");
    expect(prefixed.generic.stdio.env.PERA_API_URL).toBe("https://example.com/pera");
  });

  it("refuses anything but a pat_ token", () => {
    for (const token of ["", "Bearer pat_x", "pat_", "eyJhbGciOi.identity.token", "pat_a b", 'pat_a"; rm -rf ~', "pat_a$(id)", "pat_a\n"]) {
      expect(() => connectionCommands({ publicApiUrl: API, token }), token).toThrow(TypeError);
    }
  });

  it("refuses a public URL that is not a plain http(s) base", () => {
    for (const publicApiUrl of ["localhost:3000", "ftp://example.com", "javascript:alert(1)", "https://example.com/?token=x", "https://u:p@example.com", "https://example.com/#x"]) {
      expect(() => connectionCommands({ publicApiUrl, token: TOKEN }), publicApiUrl).toThrow(TypeError);
    }
  });
});

describe("shellQuote", () => {
  it("leaves plain words alone and double-quotes words with spaces", () => {
    expect(shellQuote("pera-mcp@0.1.0")).toBe("pera-mcp@0.1.0");
    expect(shellQuote("PERA_API_URL=https://api.pera.sh")).toBe("PERA_API_URL=https://api.pera.sh");
    expect(shellQuote("Authorization: Bearer pat_x")).toBe('"Authorization: Bearer pat_x"');
    expect(shellQuote("")).toBe('""');
  });

  it("never lets an argument expand or split in a POSIX shell", () => {
    const words = [
      "plain",
      "two words",
      "$(id)",
      "`id`",
      "$HOME",
      "${PERA_TOKEN}",
      "it's",
      'say "hi"',
      "back\\slash",
      "!bang",
      "line\nbreak",
      "*",
      "~",
      "~/x",
      "=cmd",
      "a;b|c&d>e<f",
      "tab\there",
      "",
    ];
    for (const w of words) expect(shellWord(w), JSON.stringify(w)).toBe(w);
  });

  it("uses single quotes once a double quote would not be literal", () => {
    expect(shellQuote("$(id)")).toBe("'$(id)'");
    expect(shellQuote("it's $HOME")).toBe(`'it'\\''s $HOME'`);
  });
});

describe("tryPrompt", () => {
  it("asks the assistant to pay the demo resource", () => {
    expect(tryPrompt("https://demo.pera.sh/weather")).toBe("Pay this URL: https://demo.pera.sh/weather");
  });

  it("is null without a demo resource", () => {
    expect(tryPrompt(undefined)).toBeNull();
  });
});
