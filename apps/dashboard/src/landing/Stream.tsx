// One sentence with many endings. The endings turn past like a drum: on their own, a little
// faster when you scroll, and always coming to rest on a whole line.
import { useAnimationFrame, useReducedMotion } from "motion/react";
import { useRef } from "react";

import { ui } from "./ui";

const HOLD = 2.3; // seconds on each ending
/** The same rule as the `wide` variant in index.css. */
const TWO_COLUMNS = "(min-width: 1024px), ((max-height: 540px) and (min-aspect-ratio: 3/2))";

export function Stream({ items, className }: { items: string[]; className?: string }) {
  const box = useRef<HTMLDivElement>(null);
  const reduced = useReducedMotion();
  const m = useRef({ pos: 0, goal: 0, held: 0, quiet: 0, y: -1 });

  useAnimationFrame((_, ms) => {
    const el = box.current;
    if (!el || ui.get().act !== 4) {
      m.current.y = -1;
      return;
    }
    const s = m.current;
    const dt = Math.min(ms, 60) / 1000;
    const n = items.length;
    const y = window.scrollY;
    const moved = s.y < 0 ? 0 : y - s.y;
    s.y = y;
    if (Math.abs(moved) > 0.5 && !reduced) {
      s.pos += moved / (window.innerHeight * 0.2);
      s.quiet = 0;
      s.held = 0;
    } else {
      s.quiet += dt;
      if (s.held === 0) s.goal = Math.round(s.pos);
      if (s.quiet > 0.12) {
        s.held += dt;
        if (s.held > HOLD) {
          s.goal += 1;
          s.held = 0.001;
        }
        s.pos += (s.goal - s.pos) * (reduced ? 1 : 1 - Math.exp(-dt * 6.5));
      }
    }
    const lines = el.children;
    // on a narrow page the beginning of the sentence stands above, so nothing may turn past up there
    const stacked = !matchMedia(TWO_COLUMNS).matches;
    for (let k = 0; k < n; k++) {
      const line = lines[k] as HTMLElement;
      const d = ((((k - s.pos + n / 2) % n) + n) % n) - n / 2;
      const a = Math.abs(d);
      let o = a < 0.5 ? 1 - a * 0.9 : Math.max(0, 0.55 * Math.exp(-(a - 0.5) * 1.15) - 0.03);
      if (stacked && d < 0) o *= Math.max(0, 1 + d * 1.7);
      line.style.transform = `translate3d(0, calc(-50% + ${(d * (1 - a * 0.045)).toFixed(4)} * var(--pitch)), 0) scale(${(1 - a * 0.05).toFixed(4)})`;
      line.style.opacity = o.toFixed(3);
    }
    ui.set({ never: ((Math.round(s.pos) % n) + n) % n });
  });

  return (
    <div ref={box} aria-hidden className={className}>
      {items.map((t, k) => (
        <p key={t} className="absolute inset-x-0 top-1/2 origin-left will-change-transform" style={{ opacity: k ? 0 : 1, transform: "translateY(-50%)" }}>
          {t}
        </p>
      ))}
    </div>
  );
}
