import type { ToolDefinition } from "./types";

/** sign tool (plan 5.4). Placeholder until implemented: every hook throws. */
export const signTool: ToolDefinition = {
  name: "sign",
  title: "Sign",
  description: "Not implemented yet.",
  input: undefined as never,
  requestFacts: () => {
    throw new Error("sign tool: not implemented");
  },
  resolve: async () => {
    throw new Error("sign tool: not implemented");
  },
  steps: () => [],
  build: async () => {
    throw new Error("sign tool: not implemented");
  },
  cardTitle: () => "Sign",
  finish: () => ({ status: "succeeded", result: null }),
};
