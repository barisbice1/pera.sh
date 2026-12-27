// Every request, tool and refusal the landing page talks about. The behaviour described here
// is the behaviour of apps/api: caps, rules and refusals use the default policy and rule texts.

export interface DemoRequest {
  agent: string;
  hull: string;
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
    agent: "Hermes",
    hull: "1 USDC",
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

export const TOOLS = [
  { word: "Pay", hull: "0.01 USDC", text: "A report, an API call, a dataset. pera pays x402 links in USDC, and only the sites and payees you list." },
  { word: "Swap", hull: "4 XLM", text: "XLM to USDC and back. Whatever comes out can only return to your own wallet." },
  { word: "Bridge", hull: "1 USDC", text: "USDC to Base Sepolia over Circle's CCTP, to the one address you registered and no other." },
  { word: "Sign", hull: "XDR", text: "A transaction or a message from another app, decoded into plain words before you see it." },
  { word: "Write", hull: "invoke", text: "A call to a smart contract. The ones on your list, and nothing that is not." },
];

export const NEVER = [
  { hull: "500 USDC", line: "Spend over your cap", why: "The cap counts every call of the last day, waiting ones included." },
  { hull: "to: ???", line: "Send a swap to somebody else", why: "What a swap pays out may only go to your wallet." },
  { hull: "0x9f…", line: "Bridge to a new address", why: "Only the address you confirmed with your own signature." },
  { hull: "C…", line: "Call a contract you did not list", why: "Not on the list means it never becomes a request." },
  { hull: "merge", line: "Hand over or close your account", why: "Those two operations are refused whatever the reason, always." },
  { hull: "peera", line: "Pay a look-alike website", why: "Names must match your list letter for letter." },
];

export const REPORT_URL = "https://barisbice1.github.io/pera.sh/";
export const REPO_URL = "https://github.com/barisbice1/pera.sh";
