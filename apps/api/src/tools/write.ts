import type { ToolDefinition } from "./types";

/** write tool (plan 5.4). Placeholder until implemented: every hook throws. */
export const writeTool: ToolDefinition = {
  name: "write",
  title: "Write",
  description: "Not implemented yet.",
  input: undefined as never,
  requestFacts: () => {
    throw new Error("write tool: not implemented");
  },
  resolve: async () => {
    throw new Error("write tool: not implemented");
  },
  steps: () => [],
  build: async () => {
    throw new Error("write tool: not implemented");
  },
  cardTitle: () => "Write",
  finish: () => ({ status: "succeeded", result: null }),
};
