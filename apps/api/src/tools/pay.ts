import type { ToolDefinition } from "./types";

/** pay tool (plan 5.4). Placeholder until implemented: every hook throws. */
export const payTool: ToolDefinition = {
  name: "pay",
  title: "Pay",
  description: "Not implemented yet.",
  input: undefined as never,
  requestFacts: () => {
    throw new Error("pay tool: not implemented");
  },
  resolve: async () => {
    throw new Error("pay tool: not implemented");
  },
  steps: () => [],
  build: async () => {
    throw new Error("pay tool: not implemented");
  },
  cardTitle: () => "Pay",
  finish: () => ({ status: "succeeded", result: null }),
};
