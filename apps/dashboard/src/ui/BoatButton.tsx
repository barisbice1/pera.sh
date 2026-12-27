// The way in. A paper boat waits at the end of the button; point at it and the paper floods
// the whole button while the boat sails off and the next one comes in.
import type { AnchorHTMLAttributes, ReactNode } from "react";

import { cn } from "@/lib/utils";

function PaperBoat({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 18" className={className} aria-hidden>
      <path d="M12 1.2 6.9 8.8h10.2z" fill="currentColor" opacity=".62" />
      <path d="M1.2 7.6 6 9.9h12l4.8-2.3-3.6 8.9H4.8z" fill="currentColor" />
    </svg>
  );
}

export function BoatButton({ children, className, size = "md", ...rest }: AnchorHTMLAttributes<HTMLAnchorElement> & { children: ReactNode; size?: "md" | "lg" }) {
  return (
    <a {...rest} className={cn("boat-button", size === "lg" && "is-lg", className)}>
      <span>{children}</span>
      <span aria-hidden className="boat-button-paper">
        <span>{children}</span>
        <span className="boat-button-dock">
          <PaperBoat />
          <PaperBoat />
        </span>
      </span>
    </a>
  );
}
