// The bar at the top. It lies flat across the page until you scroll, then gathers itself
// into a strip of paper; the mark under the links slides to wherever you point, and rests on
// the part of the story you are in.
import { motion, useMotionValueEvent, useScroll } from "motion/react";
import { useEffect, useState } from "react";
import { Link } from "react-router-dom";

import { Logo } from "@/brand/Logo";
import { cn } from "@/lib/utils";
import { BoatButton } from "@/ui/BoatButton";
import { ThemeToggle } from "@/ui/ThemeToggle";

import { useUi } from "./ui";

const ITEMS: Array<{ label: string; to: number; acts: number[] }> = [
  { label: "How it works", to: 1, acts: [1] },
  { label: "What it can ask", to: 2, acts: [2, 3] },
  { label: "What it cannot do", to: 4, acts: [4] },
  { label: "The name", to: 5, acts: [5] },
];

const spring = { type: "spring", stiffness: 260, damping: 30 } as const;
const slide = { type: "spring", stiffness: 420, damping: 36 } as const;

export function Nav({ onOpen, to }: { onOpen: () => void; to: (act: number) => void }) {
  const { scrollY } = useScroll();
  const [gathered, setGathered] = useState(false);
  useMotionValueEvent(scrollY, "change", (y) => setGathered(y > 24));
  const read = () => ({ vw: window.innerWidth, low: window.innerHeight <= 540 && window.innerWidth / window.innerHeight >= 1.5 });
  const [{ vw, low }, setSize] = useState(read);
  useEffect(() => {
    const on = () => setSize(read());
    window.addEventListener("resize", on);
    return () => window.removeEventListener("resize", on);
  }, []);
  const small = vw < 640;
  const act = useUi((s) => s.act);
  const [hover, setHover] = useState<string | null>(null);
  const here = ITEMS.find((i) => i.acts.includes(act))?.label ?? null;
  const mark = hover ?? here;

  const shape = gathered
    ? { maxWidth: Math.min(1060, vw - (small ? 20 : 40)), marginTop: low ? 5 : small ? 8 : 12, height: low ? 48 : 58, borderRadius: 16, paddingLeft: small ? 16 : 22, paddingRight: low ? 5 : 9 }
    : { maxWidth: vw, marginTop: 0, height: low ? 52 : 72, borderRadius: 0, paddingLeft: small ? 20 : 32, paddingRight: small ? 20 : 32 };

  return (
    <header className="pointer-events-none fixed inset-x-0 top-0 z-30 flex justify-center">
      <motion.div
        initial={false}
        animate={shape}
        transition={spring}
        className={cn("pointer-events-auto flex w-full items-center gap-1.5 transition-[background-color,box-shadow] duration-500 sm:gap-2", gathered ? "bg-surface/95 shadow-[0_1px_2px_rgba(4,50,58,.08),0_16px_36px_-20px_rgba(4,50,58,.5)] dark:shadow-[0_16px_36px_-18px_rgba(0,0,0,.7)]" : "bg-transparent")}
      >
        <Link to="/" aria-label="pera, back to the top" className="logo mr-auto" onClick={() => to(0)}>
          <Logo />
        </Link>
        <nav className="hidden items-center lg:flex" aria-label="On this page" onPointerLeave={() => setHover(null)}>
          {ITEMS.map(({ label, to: i }) => (
            <button key={label} type="button" onClick={() => to(i)} onPointerEnter={() => setHover(label)} onFocus={() => setHover(label)} onBlur={() => setHover(null)} aria-current={here === label ? "true" : undefined} className="relative px-3.5 py-2 text-[15px] font-[560]">
              {mark === label && (
                <motion.span layoutId="nav-mark" transition={slide} className="absolute inset-0 rounded-[10px] bg-ink/9">
                  {/* the bar that locks a link of the chain */}
                  <span className="absolute inset-x-[calc(50%-9px)] bottom-[3px] h-[2.5px] rounded-full bg-turquoise" />
                </motion.span>
              )}
              <span className="relative">{label}</span>
            </button>
          ))}
        </nav>
        <ThemeToggle className="lg:ml-1" />
        <BoatButton
          href="/home"
          onClick={(e) => {
            e.preventDefault();
            onOpen();
          }}
        >
          Open pera
        </BoatButton>
      </motion.div>
    </header>
  );
}
