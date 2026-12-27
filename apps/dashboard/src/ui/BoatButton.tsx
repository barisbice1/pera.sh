// The way in. A paper boat waits at the end of the button. Point at it and the paper floods the
// whole button: the boat sails off and an assistant that can use pera takes its berth, another
// one every time you come back.
import { useRef, useState, type AnchorHTMLAttributes, type ReactNode } from "react";

import { AgentLogo } from "@/brand/agents";
import { cn } from "@/lib/utils";

/** All of these take a remote MCP server with a bearer header, which is what pera needs. */
const CREW = ["Claude", "Codex", "Grok", "Hermes"];

function PaperBoat({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 18" className={className} aria-hidden>
      <path d="M12 1.2 6.9 8.8h10.2z" fill="currentColor" opacity=".62" />
      <path d="M1.2 7.6 6 9.9h12l4.8-2.3-3.6 8.9H4.8z" fill="currentColor" />
    </svg>
  );
}

export function BoatButton({ children, className, size = "md", ...rest }: AnchorHTMLAttributes<HTMLAnchorElement> & { children: ReactNode; size?: "md" | "lg" }) {
  const [next, setNext] = useState(0);
  const timer = useRef(0);
  return (
    <a
      {...rest}
      onPointerEnter={() => window.clearTimeout(timer.current)}
      // the next one is called once this one is out of sight
      onPointerLeave={() => (timer.current = window.setTimeout(() => setNext((n) => (n + 1) % CREW.length), 600))}
      className={cn("boat-button", size === "lg" && "is-lg", className)}
    >
      <span>{children}</span>
      <span aria-hidden className="boat-button-paper">
        <span>{children}</span>
        <span className="boat-button-dock">
          <AgentLogo name={CREW[next]} className="is-guest" />
          <PaperBoat className="is-boat" />
        </span>
      </span>
    </a>
  );
}
