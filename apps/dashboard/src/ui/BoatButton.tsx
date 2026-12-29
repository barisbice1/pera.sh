// The way in. A paper boat waits at the end of the button. Point at it and the paper floods the
// whole button: the boat sails off and an assistant that can use pera takes its berth, another
// one every time.
import { useState, type AnchorHTMLAttributes, type ReactNode } from "react";

import { AgentLogo } from "@/brand/agents";
import { cn } from "@/lib/utils";

/** All of these take a remote MCP server with a bearer header, which is what pera needs. */
const CREW = ["Claude", "Codex", "Grok", "Hermes"];
/** One queue for all the buttons, kept over a reload, so that nobody is called twice in a row. */
const QUEUE = "pera:crew";
let last = -1;
function call(): number {
  try {
    if (last < 0) last = Number(localStorage.getItem(QUEUE) ?? -1);
    last = (last + 1) % CREW.length || 0;
    localStorage.setItem(QUEUE, String(last));
  } catch {
    last = (last + 1) % CREW.length;
  }
  return last;
}
/** Where the ones wait whose turn it is not, also while the pointer is on the button. */
const ASHORE = { transform: "translate(-190%, -50%) rotate(-40deg)" };

function PaperBoat({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 18" className={className} aria-hidden>
      <path d="M12 1.2 6.9 8.8h10.2z" fill="currentColor" opacity=".62" />
      <path d="M1.2 7.6 6 9.9h12l4.8-2.3-3.6 8.9H4.8z" fill="currentColor" />
    </svg>
  );
}

export function BoatButton({ children, className, size = "md", ...rest }: AnchorHTMLAttributes<HTMLAnchorElement> & { children: ReactNode; size?: "md" | "lg" }) {
  const [guest, setGuest] = useState(-1);
  return (
    <a
      {...rest}
      // a finger never sees the guest, so it does not use up a turn
      onPointerEnter={(e) => e.pointerType !== "touch" && setGuest(call())}
      className={cn("boat-button", size === "lg" && "is-lg", className)}
    >
      <span>{children}</span>
      <span aria-hidden className="boat-button-paper">
        <span>{children}</span>
        <span className="boat-button-dock">
          {/* all of them are there: one can still be leaving while the next one comes in */}
          {CREW.map((n, i) => (
            <AgentLogo key={n} name={n} className="is-guest" style={i === guest ? undefined : ASHORE} />
          ))}
          <PaperBoat className="is-boat" />
        </span>
      </span>
    </a>
  );
}
