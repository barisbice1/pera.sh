import type { ToolDefinition } from "./types";

/** bridge tool (plan 5.4). Placeholder until implemented: every hook throws. */
export const bridgeTool: ToolDefinition = {
  name: "bridge",
  title: "Bridge",
  description: "Not implemented yet.",
  input: undefined as never,
  requestFacts: () => {
    throw new Error("bridge tool: not implemented");
  },
  resolve: async () => {
    throw new Error("bridge tool: not implemented");
  },
  steps: () => [],
  build: async () => {
    throw new Error("bridge tool: not implemented");
  },
  cardTitle: () => "Bridge",
  finish: () => ({ status: "succeeded", result: null }),
};
