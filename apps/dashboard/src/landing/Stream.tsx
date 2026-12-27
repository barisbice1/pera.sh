// One sentence with many endings. They drift past slowly on their own, never stopping; scroll and
// they go with you, up or down, and then keep drifting the way you sent them.
import { useAnimationFrame, useReducedMotion } from "motion/react";
import { useRef } from "react";

import { ui } from "./ui";

const DRIFT = 0.46; // endings a second, before they linger
/** The same rule as the `wide` variant in index.css. */
const TWO_COLUMNS = "(min-width: 1024px), ((max-height: 540px) and (min-aspect-ratio: 3/2))";

export function Stream({ items, className }: { items: string[]; className?: string }) {
  const box = useRef<HTMLDivElement>(null);
  const reduced = useReducedMotion();
  const m = useRef({ pos: 0, v: DRIFT, dir: 1, held: 0, y: -1 });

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
    if (reduced) {
      // no drifting: one ending after the other, each in its place
      s.held += dt;
      if (s.held > 3) {
        s.held = 0;
        s.pos = Math.round(s.pos) + 1;
      }
    } else {
      const pushed = Math.abs(moved) > 0.5;
      if (pushed) s.dir = Math.sign(moved);
      const want = pushed ? Math.max(-12, Math.min(12, moved / (window.innerHeight * 0.2) / dt)) : s.dir * DRIFT * (1 - 0.72 * Math.cos(s.pos * Math.PI * 2)); // slower while one completes the sentence
      s.v += (want - s.v) * (1 - Math.exp(-dt * (pushed ? 16 : 4)));
      s.pos += s.v * dt;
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
