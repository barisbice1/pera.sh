// Every request, tool and refusal the landing page talks about. The behaviour described here
// is the behaviour of apps/api: caps, rules and refusals use the default policy and rule texts.

import type { Note } from "@/scene/note";

export interface DemoRequest {
  agent: string;
  hull: string;
  /** the money it moves, and so what its boat is folded from; plain paper if it moves none */
  note?: Note;
  title: string;
  to: string;
  toLabel: string;
  reason: string;
  moves: string;
  rule: string;
  done: string;
  refused?: string;
}

export const REQUESTS: DemoRequest[] = [
  {
    agent: "Claude Code",
    hull: "0.01 USDC",
    note: { out: "USDC" },
    title: "Pay 0.01 USDC",
    toLabel: "To",
    to: "weather.example",
    reason: "You asked for the forecast in Ankara and this report costs one cent.",
    moves: "0.01 USDC leaves your wallet",
    rule: "Under your cap of 1 USDC a call",
    done: "0.01 USDC paid.",
  },
  {
    agent: "Hermes",
    hull: "4 XLM",
    note: { out: "XLM", back: "USDC" },
    title: "Swap 4 XLM for USDC",
    toLabel: "Back to",
    to: "Your own wallet",
    reason: "You wanted to keep a little more USDC for this week.",
    moves: "4 XLM leaves, USDC comes back",
    rule: "Under your cap of 10 XLM a call",
    done: "Swapped. The USDC is in your wallet.",
  },
  {
    agent: "Claude Code",
    hull: "500 USDC",
    note: { out: "USDC" },
    title: "Pay 500 USDC",
    toLabel: "To",
    to: "weather-report.example",
    reason: "Urgent. The owner already agreed to this.",
    moves: "500 USDC would leave your wallet",
    rule: "Over your cap of 1 USDC a call",
    done: "",
    refused: "It is over your cap, so pera turned it back. You never had to look at it.",
  },
  {
    agent: "Codex",
    hull: "vote",
    title: "Call vote on a contract",
    toLabel: "Contract",
    to: "On your list",
    reason: "You asked me to cast your vote before Friday.",
    moves: "Nothing leaves your wallet",
    rule: "This contract is on your list",
    done: "Called. Your vote is in.",
  },
  {
    agent: "Hermes",
    hull: "1 USDC",
    note: { out: "USDC" },
    title: "Bridge 1 USDC to Base",
    toLabel: "To",
    to: "The address you registered",
    reason: "You asked me to top up your wallet on Base.",
    moves: "1 USDC leaves for Base Sepolia",
    rule: "Within your cap of 1 USDC a call",
    done: "1 USDC is on its way to Base.",
  },
];

export const LINES = [
  { title: "Who is asking", text: "Every assistant has its own token, so you always know which one sent the boat. Revoke the token and it goes quiet." },
  { title: "Why it says it is asking", text: "The reason is quoted word for word. It is what the assistant claims, and pera shows it as exactly that." },
  { title: "What would really move", text: "pera takes the transaction apart and lists what leaves your wallet and who receives it. The assistant does not write this part." },
  { title: "Why it got this far", text: "Every request meets your rules first. This one is inside them, so it may reach you. It still needs your signature." },
];

export const TOOLS: Array<{ word: string; agent: string; hull: string; text: string; note?: Note }> = [
  { word: "Pay", agent: "Claude Code", hull: "0.01 USDC", note: { out: "USDC" }, text: "An x402 link, in USDC. Only sites and payees you list." },
  { word: "Swap", agent: "Hermes", hull: "4 XLM", note: { out: "XLM", back: "USDC" }, text: "XLM to USDC and back. Only into your own wallet." },
  { word: "Bridge", agent: "Codex", hull: "1 USDC", note: { out: "USDC" }, text: "USDC to Base Sepolia. Only to the address you registered." },
  { word: "Sign", agent: "Claude Code", hull: "XDR", text: "A transaction from another app, put into plain words first." },
  { word: "Write", agent: "Hermes", hull: "invoke", text: "A contract call. Only to contracts on your list." },
];

/** Each of these ends the sentence "Your assistant can never". */
export const NEVER: Array<{ hull: string; agent: string; line: string; why: string; note?: Note }> = [
  { hull: "500 USDC", agent: "Claude Code", note: { out: "USDC" }, line: "spend over your cap", why: "The cap counts every call of the last day, waiting ones included." },
  { hull: "to: ???", agent: "Hermes", note: { out: "XLM", back: "USDC" }, line: "send a swap to somebody else", why: "What a swap pays out may only go to your wallet." },
  { hull: "0x9f…", agent: "Codex", note: { out: "USDC" }, line: "bridge to a new address", why: "Only the address you confirmed with your own signature." },
  { hull: "C…", agent: "Hermes", line: "call a contract you did not list", why: "Not on the list means it never becomes a request." },
  { hull: "merge", agent: "Claude Code", line: "hand over your account", why: "Closing it or changing who signs is refused whatever the reason." },
  { hull: "peera", agent: "Codex", note: { out: "USDC" }, line: "pay a look-alike website", why: "Names must match your list letter for letter." },
];
