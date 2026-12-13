import type { ToolDefinition } from "./types";

/** swap tool (plan 5.4). Placeholder until implemented: every hook throws. */
export const swapTool: ToolDefinition = {
  name: "swap",
  title: "Swap",
  description: "Not implemented yet.",
  input: undefined as never,
  requestFacts: () => {
    throw new Error("swap tool: not implemented");
  },
  resolve: async () => {
    throw new Error("swap tool: not implemented");
  },
  steps: () => [],
  build: async () => {
    throw new Error("swap tool: not implemented");
  },
  cardTitle: () => "Swap",
  finish: () => ({ status: "succeeded", result: null }),
};
