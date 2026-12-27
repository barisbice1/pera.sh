// The top of the dashboard: the same water as the landing page, showing what is true right now.
// Every waiting approval is a boat at the chain. The chain is down only while an auto grant runs.
import { useEffect, useRef, useState } from "react";

import type { Approval } from "@/lib/api";
import { assetCode, amount, TOOL_NAME } from "@/lib/format";
import { useTheme } from "@/lib/theme";
import { cn } from "@/lib/utils";
import { Stage } from "@/scene/stage";
import type { Vessel } from "@/scene/vessel";

const BERTHS = [4.4, 0.2, 8.4, -4, -8.2];
// a phone shows three boats side by side and says how many wait in words
const NARROW = [0, 2.75, -2.75];
const MIDDLE = [3.4, 0, 6.7, -3.4, -6.7];

export function hull(a: Approval): string {
  const out = Object.entries(a.card.outflows).sort((x, y) => (assetCode(x[0]) === "XLM" ? 1 : 0) - (assetCode(y[0]) === "XLM" ? 1 : 0))[0];
  if (a.tool !== "sign" && a.tool !== "write" && out) return `${amount(out[1], 4)} ${assetCode(out[0])}`;
  return TOOL_NAME[a.tool].toLowerCase();
}

class Boats {
  private at = new Map<string, { v: Vessel; berth: number; leaving: boolean }>();
  private passing = 0;
  down = false;

  constructor(
    readonly stage: Stage,
    private onMove: (id: string, x: number, y: number) => void,
    private berths = BERTHS,
  ) {
    stage.director = (dt, t) => this.tick(dt, t);
  }

  sync(open: Approval[], fate: (id: string) => "passed" | "gone") {
    for (const a of open) {
      if (this.at.has(a.id)) continue;
      const used = new Set([...this.at.values()].filter((b) => !b.leaving).map((b) => b.berth));
      const berth = this.berths.findIndex((_, i) => !used.has(i));
      if (berth < 0) continue;
      const v = this.stage.addVessel({ title: hull(a), lines: [TOOL_NAME[a.tool]] });
      const x = this.berths[berth]!;
      v.scale = this.berths === NARROW ? 1.05 : 1.35;
      v.place(x * 1.5, this.at.size ? -16 : -11 - berth * 2, 0);
      v.restHeading = x > 0 ? -1.0 : 1.0;
      v.sailTo(x, -3.1, 3);
      this.at.set(a.id, { v, berth, leaving: false });
    }
    for (const [id, b] of this.at) {
      if (b.leaving || open.some((a) => a.id === id)) continue;
      b.leaving = true;
      b.v.restHeading = null;
      if (fate(id) === "passed") {
        this.passing = 3.6;
        b.v.sailTo(b.v.pos.x * 0.6, 16, 3.2);
      } else b.v.sailTo(b.v.pos.x * 2.4, -40, 3);
    }
  }

  private tick(dt: number, _t: number) {
    this.passing = Math.max(0, this.passing - dt);
    this.stage.chain.target = this.down || this.passing > 0 ? 1 : 0;
    for (const [id, b] of this.at) {
      if (b.leaving) {
        // hold a boat that may pass until the chain is out of its way
        if (b.v.goal.y > 0 && this.stage.chain.lowered < 0.55 && b.v.pos.y > -2.6 && b.v.pos.y < 0) b.v.vel.set(0, 0);
        if (b.v.pos.y > 14 || b.v.pos.y < -36) {
          this.stage.removeVessel(b.v);
          this.at.delete(id);
          continue;
        }
      }
      const p = this.stage.project(b.v.pos.x, 2.15, b.v.pos.y);
      this.onMove(id, p.x, b.leaving ? -999 : p.y);
    }
  }
}

export function Harbour({ open, down, fate, onPick, single, className, children }: { open: Approval[]; down: boolean; fate: (id: string) => "passed" | "gone"; onPick?: (id: string) => void; single?: boolean; className?: string; children?: React.ReactNode }) {
  const box = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const tags = useRef(new Map<string, HTMLButtonElement>());
  const boats = useRef<Boats | null>(null);
  const [ready, setReady] = useState(false);
  const { theme } = useTheme();
  const latest = useRef({ open, fate, down });
  latest.current = { open, fate, down };

  useEffect(() => {
    const el = box.current;
    const c = canvas.current;
    if (!el || !c) return;
    let stage: Stage;
    try {
      stage = new Stage(c, { reduced: matchMedia("(prefers-reduced-motion: reduce)").matches, dense: false, night: document.documentElement.classList.contains("dark") });
    } catch {
      return;
    }
    const b = new Boats(stage, (id, x, y) => {
      const t = tags.current.get(id);
      if (t) t.style.transform = `translate3d(${x}px,${y}px,0) translate(-50%,-100%)`;
    }, single ? [0] : el.clientWidth < 640 ? NARROW : el.clientWidth < 960 ? MIDDLE : BERTHS);
    boats.current = b;
    b.down = latest.current.down;
    const layout = () => {
      const r = el.getBoundingClientRect();
      const wide = r.width / r.height > 1.9;
      stage.resize(r.width, r.height);
      Object.assign(stage.view, wide ? { x: 0, y: 4.2, z: 13, lx: 0, ly: 1.5, lz: -2, fov: 25 } : single ? { x: 0.6, y: 5.6, z: 15, lx: 0.6, ly: 0.5, lz: -2, fov: 27 } : { x: 0, y: 5.2, z: 14, lx: 0, ly: 1.7, lz: -2, fov: 32 });
      stage.cut();
    };
    layout();
    b.sync(latest.current.open, latest.current.fate);
    const ro = new ResizeObserver(layout);
    ro.observe(el);
    const move = (e: PointerEvent) => {
      const r = c.getBoundingClientRect();
      stage.movePointer(e.clientX - r.left, e.clientY - r.top);
    };
    el.addEventListener("pointermove", move);
    // no point in moving water nobody can see
    let on = false;
    const io = new IntersectionObserver(([e]) => {
      if (e!.isIntersecting === on) return;
      on = e!.isIntersecting;
      if (on) stage.start();
      else stage.stop();
    });
    io.observe(el);
    const id = window.setTimeout(() => setReady(true), 120);
    if (import.meta.env.DEV) Object.assign(window, { harbour: stage });
    return () => {
      window.clearTimeout(id);
      ro.disconnect();
      io.disconnect();
      el.removeEventListener("pointermove", move);
      stage.dispose();
      boats.current = null;
    };
  }, [single]);

  useEffect(() => {
    const b = boats.current;
    if (!b) return;
    b.down = down;
    b.sync(open, fate);
  }, [open, down, fate]);

  useEffect(() => {
    if (boats.current) boats.current.stage.nightTarget = theme === "dark" ? 1 : 0;
  }, [theme]);

  return (
    <div ref={box} className={cn("relative isolate overflow-clip rounded-[18px] bg-aqua dark:bg-[#0a4a54]", className)}>
      <canvas ref={canvas} aria-hidden className={cn("absolute inset-0 size-full transition-opacity duration-700", ready ? "opacity-100" : "opacity-0")} />
      {(onPick ? open.slice(0, BERTHS.length) : []).map((a) => (
        <button
          key={a.id}
          type="button"
          ref={(e) => {
            if (e) tags.current.set(a.id, e);
            else tags.current.delete(a.id);
          }}
          onClick={() => onPick?.(a.id)}
          style={{ transform: "translate3d(-999px,-999px,0)" }}
          className="absolute top-0 left-0 rounded-[8px] bg-paper px-2.5 py-1.5 text-[13.5px] font-[620] whitespace-nowrap sm:px-3 sm:text-[14px] text-paper-ink shadow-[0_8px_20px_-10px_rgba(4,50,58,.6)] transition-colors hover:bg-paper-ink hover:text-paper"
        >
          {a.tool === "sign" || a.tool === "write" ? TOOL_NAME[a.tool] : (<><span className="hidden sm:inline">{TOOL_NAME[a.tool]} </span>{hull(a)}</>)}
        </button>
      ))}
      {children}
    </div>
  );
}
