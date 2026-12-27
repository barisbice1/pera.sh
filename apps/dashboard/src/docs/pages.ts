import { API_URL } from "@/lib/config";

import approvals from "./content/approvals.md?raw";
import assistants from "./content/assistants.md?raw";
import autoMode from "./content/auto-mode.md?raw";
import credits from "./content/credits.md?raw";
import develop from "./content/develop.md?raw";
import errors from "./content/errors.md?raw";
import introduction from "./content/introduction.md?raw";
import limits from "./content/limits.md?raw";
import quickstart from "./content/quickstart.md?raw";
import results from "./content/results.md?raw";
import ruleCodes from "./content/rule-codes.md?raw";
import rules from "./content/rules.md?raw";
import security from "./content/security.md?raw";
import stopping from "./content/stopping.md?raw";
import tools from "./content/tools.md?raw";

export interface Page {
  slug: string;
  title: string;
  lead: string;
  body: string;
}

/** Where assistants reach pera. On a developer's machine the docs keep the placeholder. */
export const API = API_URL.startsWith("https://") ? API_URL : "https://<api>";
const at = (md: string) => md.replaceAll("https://<api>", API);

export const GROUPS: Array<{ name: string; pages: Page[] }> = [
  {
    name: "Start here",
    pages: [
      { slug: "", title: "What pera is", lead: "A wallet your AI assistant can ask, and only you can open.", body: at(introduction) },
      { slug: "quickstart", title: "Quickstart", lead: "From nothing to a first signed payment, in about five steps.", body: at(quickstart) },
      { slug: "assistants", title: "Connect an assistant", lead: "One address, one token, and the lines to paste for each assistant.", body: at(assistants) },
    ],
  },
  {
    name: "Using pera",
    pages: [
      { slug: "approvals", title: "Approvals", lead: "What you see when an assistant asks, and what your signature does.", body: at(approvals) },
      { slug: "rules", title: "Rules and caps", lead: "How much may leave, to whom, and what is refused whatever you say.", body: at(rules) },
      { slug: "auto-mode", title: "Auto mode", lead: "Let small things pass without asking, for a time you choose.", body: at(autoMode) },
      { slug: "stopping", title: "Stopping pera", lead: "Every way to say stop, and how to leave with your wallet.", body: at(stopping) },
    ],
  },
  {
    name: "For assistants",
    pages: [
      { slug: "tools", title: "Tools", lead: "The seven things an assistant can call, with every field.", body: at(tools) },
      { slug: "results", title: "Answers and statuses", lead: "What comes back from a call, and what to do with it.", body: at(results) },
      { slug: "errors", title: "Limits and errors", lead: "How much can be asked, and what each refusal means.", body: at(errors) },
      { slug: "rule-codes", title: "Rule codes", lead: "Every reason pera can give, word for word.", body: at(ruleCodes) },
    ],
  },
  {
    name: "Under the water",
    pages: [
      { slug: "security", title: "Keys and trust", lead: "Who holds which key, and what you rely on when you use pera.", body: at(security) },
      { slug: "limits", title: "Known limits", lead: "What pera does not do, or not yet.", body: at(limits) },
      { slug: "develop", title: "Run it yourself", lead: "The whole product on your own computer, without a single account.", body: at(develop) },
      { slug: "credits", title: "Credits and licences", lead: "Whose work pera stands on.", body: at(credits) },
    ],
  },
];

export const PAGES = GROUPS.flatMap((g) => g.pages);
export const hrefOf = (p: Page) => (p.slug ? `/docs/${p.slug}` : "/docs");
