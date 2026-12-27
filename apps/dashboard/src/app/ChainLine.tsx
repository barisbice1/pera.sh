import { animate, useMotionValue, useMotionValueEvent, useReducedMotion } from "motion/react";
import { useEffect, useRef } from "react";

import { cn } from "@/lib/utils";

const N = 15;
const W = 200;
const H = 56;
const WATER = 34;

/** The chain in one line: hanging over the water, or lying under it. */
export function ChainLine({ down, className }: { down: boolean; className?: string }) {
  const links = useRef<SVGGElement>(null);
  const v = useMotionValue(down ? 1 : 0);
  const still = useReducedMotion();
  const draw = (t: number) => {
    const g = links.current;
    if (!g) return;
    const at = (u: number): [number, number] => {
      const sag = 4 * u * (1 - u);
      return [u * W, 9 + sag * (11 + t * 24) + t * 3];
    };
    Array.from(g.children).forEach((c, i) => {
      const [x0, y0] = at(i / N);
      const [x1, y1] = at((i + 1) / N);
      const x = (x0 + x1) / 2;
      const y = (y0 + y1) / 2;
      const a = (Math.atan2(y1 - y0, x1 - x0) * 180) / Math.PI;
      c.setAttribute("transform", `translate(${x} ${y}) rotate(${a})`);
      (c as SVGElement).style.opacity = String(y > WATER + 2 ? 0.45 : 1);
    });
  };
  useMotionValueEvent(v, "change", draw);
  useEffect(() => {
    draw(v.get());
    const c = animate(v, down ? 1 : 0, still ? { duration: 0 } : { type: "spring", stiffness: 60, damping: 9 });
    return () => c.stop();
  }, [down, still, v]);
  return (
    <svg viewBox={`0 0 ${W} ${H}`} className={cn("w-full overflow-visible", className)} fill="none" aria-hidden>
      <path d={`M0 ${WATER}${Array.from({ length: 10 }, () => "q5 -3 10 0t10 0").join("")}V${H}H0Z`} fill="var(--aqua)" opacity="0.28" />
      <path d={`M0 ${WATER}${Array.from({ length: 10 }, () => "q5 -3 10 0t10 0").join("")}`} stroke="var(--turquoise)" strokeWidth="1.4" />
      <g ref={links} stroke="currentColor" strokeWidth="2.6" strokeLinecap="round">
        {Array.from({ length: N }, (_, i) => (i % 2 ? <path key={i} d="M-8.6 0H8.6" /> : <rect key={i} x="-9" y="-3.9" width="18" height="7.8" rx="3.9" />))}
      </g>
    </svg>
  );
}
