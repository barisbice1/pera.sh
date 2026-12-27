import { motion } from "motion/react";
import { useId } from "react";

import { useTheme } from "@/lib/theme";
import { cn } from "@/lib/utils";

const spring = { type: "spring", stiffness: 170, damping: 20 } as const;

/** The sun over the water, or the moon. */
export function ThemeToggle({ className }: { className?: string }) {
  const { theme, toggle } = useTheme();
  const bite = useId();
  const night = theme === "dark";
  return (
    <button type="button" onClick={toggle} aria-label={night ? "Switch to day" : "Switch to night"} title={night ? "Day" : "Night"} className={cn("grid size-10 place-items-center rounded-[10px] text-current transition-colors hover:bg-ink/8", className)}>
      <svg viewBox="0 0 24 24" className="size-[22px]" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden>
        <defs>
          <mask id={bite}>
            <rect width="24" height="24" fill="#fff" stroke="none" />
            <motion.circle r="4.6" fill="#000" stroke="none" cy="6.6" initial={false} animate={{ cx: night ? 15.2 : 24 }} transition={spring} />
          </mask>
        </defs>
        <motion.circle cx="12" r="5" fill="currentColor" stroke="none" mask={`url(#${bite})`} initial={false} animate={{ cy: night ? 8 : 9 }} transition={spring} />
        <path d="M3 18.4c1.5 0 1.5 1.1 3 1.1s1.5-1.1 3-1.1 1.5 1.1 3 1.1 1.5-1.1 3-1.1 1.5 1.1 3 1.1 1.5-1.1 3-1.1" />
      </svg>
    </button>
  );
}
