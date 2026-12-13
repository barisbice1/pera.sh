import { bridgeTool } from "./bridge";
import { payTool } from "./pay";
import { signTool } from "./sign";
import { swapTool } from "./swap";
import type { ToolRegistry } from "./types";
import { writeTool } from "./write";

/** The five owner-policy tools (plan 5.4), by name. approval_status and wallet live in mcp/. */
export const TOOLS: ToolRegistry = {
  sign: signTool,
  write: writeTool,
  swap: swapTool,
  bridge: bridgeTool,
  pay: payTool,
};
