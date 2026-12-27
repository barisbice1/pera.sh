import { cn } from "@/lib/utils";

/** One link of the chain, with the next one passing through it. */
export function Mark({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 44 28" fill="none" className={cn("h-[1em] w-auto", className)} aria-hidden>
      <path d="M24.5 24.5H14A10.5 10.5 0 0 1 14 3.5h9a10.5 10.5 0 0 1 10 7.3" stroke="currentColor" strokeWidth="5" strokeLinecap="round" />
      <path d="M33 17.2a10.5 10.5 0 0 1-3 4.6" stroke="currentColor" strokeWidth="5" strokeLinecap="round" />
      <path className="mark-bar" d="M19 14h22" stroke="currentColor" strokeWidth="5" strokeLinecap="round" />
    </svg>
  );
}

export function Logo({ className }: { className?: string }) {
  return (
    <span className={cn("inline-flex items-center gap-[0.42em] font-display text-[22px] leading-none font-[740] tracking-[-0.02em]", className)}>
      <Mark className="h-[0.78em]" />
      pera
    </span>
  );
}
