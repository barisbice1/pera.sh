// The top of the dashboard: the same water as the landing page, showing what is true right now.
// Every waiting approval is a boat at the chain. The chain is down only while an auto grant runs.
import { useEffect, useRef, useState } from "react";

import { moneyIn } from "@/brand/coins";
import type { Approval } from "@/lib/api";
import { assetCode, amount, num, TOOL_NAME, USDC } from "@/lib/format";
import { useMe } from "@/lib/data";
import { useTheme } from "@/lib/theme";
import { cn } from "@/lib/utils";
import { coinsFor } from "@/scene/hoard";
import { Stage } from "@/scene/stage";
import type { Vessel } from "@/scene/vessel";

/** The most boats that lie at the chain at one time. */
const MOST = 5;
// a phone shows three boats side by side and says how many wait in words
const NARROW = [0, 2.75, -2.75];

/** Places at the chain for water that is seen `half` to each side of the middle: only as many as
 *  show a whole boat. They are taken from the right, because the words are on the left. */
function places(half: number): number[] {
  const end = half - 1.9;
  const n = Math.min(MOST, Math.max(3, Math.floor((2 * end) / 3.3) + 1));
  const gap = Math.min(4.2, (2 * end) / (n - 1));
  return Array.from({ length: n }, (_, i) => (i - (n - 1) / 2) * gap).sort((a, b) => Math.abs(a - 3) - Math.abs(b - 3));
}

export function hull(a: Approval): string {
  const out = Object.entries(a.card.outflows).sort((x, y) => (assetCode(x[0]) === "XLM" ? 1 : 0) - (assetCode(y[0]) === "XLM" ? 1 : 0))[0];
  if (a.tool !== "sign" && a.tool !== "write" && out) return `${amount(out[1], 4)} ${assetCode(out[0])}`;
  return TOOL_NAME[a.tool].toLowerCase();
}

/** What was on the floor when the harbour was last seen, so that what changed since then can be watched. */
let lay: { USDC: number; XLM: number } | null = null;

interface Tag {
  id: string;
  x: number;
  y: number;
}

class Boats {
  private at = new Map<string, { v: Vessel; berth: number; leaving: boolean }>();
  private passing = 0;
  down = false;

  constructor(
    readonly stage: Stage,
    private onMove: (tags: Tag[]) => void,
    private berths: number[],
  ) {
    stage.director = (dt, t) => this.tick(dt, t);
  }

  /** The water has another width: everyone moves up, and a boat without a place is taken off it. */
  moor(berths: number[]) {
    if (berths.length === this.berths.length && berths.every((x, i) => Math.abs(x - this.berths[i]!) < 0.05)) return;
    this.berths = berths;
    for (const [id, b] of this.at) {
      if (b.leaving) continue;
      const x = berths[b.berth];
      if (x === undefined) {
        this.stage.removeVessel(b.v);
        this.at.delete(id);
        continue;
      }
      b.v.restHeading = x > 0 ? -1.0 : 1.0;
      b.v.sailTo(x, -3.1, 3);
    }
  }

  sync(open: Approval[], fate: (id: string) => "passed" | "gone") {
    for (const a of open) {
      if (this.at.has(a.id)) continue;
      const used = new Set([...this.at.values()].filter((b) => !b.leaving).map((b) => b.berth));
      const berth = this.berths.findIndex((_, i) => !used.has(i));
      if (berth < 0) continue;
      const v = this.stage.addVessel({ title: hull(a), lines: [TOOL_NAME[a.tool]], note: moneyIn(a.tool, a.card.outflows) });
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
    const tags: Tag[] = [];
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
      tags.push({ id, x: p.x, y: b.leaving ? -999 : p.y });
    }
    this.onMove(tags);
  }
}

export function Harbour({ open, down, fate, onPick, className, children }: { open: Approval[]; down: boolean; fate: (id: string) => "passed" | "gone"; onPick?: (id: string) => void; className?: string; children?: React.ReactNode }) {
  const box = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const tags = useRef(new Map<string, HTMLButtonElement>());
  const boats = useRef<Boats | null>(null);
  const [ready, setReady] = useState(false);
  const { theme } = useTheme();
  const again = useRef(() => {});
  // the wallet's own balance, in coins: one hundred XLM count as much as one USDC
  const me = useMe().data;
  const usdc = me ? coinsFor(num(me.balances?.classic.find((b) => b.asset === USDC.sac)?.amount)) : -1;
  const xlm = me ? coinsFor(num(me.balances?.xlm), 100) : -1;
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
    const half = new Map<string, number>();
    let room = el.clientWidth;
    let words = { right: 0, bottom: 0 };
    const b = new Boats(stage, (all) => {
      const shown = all.filter((t) => t.y > -900 && tags.current.has(t.id)).sort((p, q) => p.x - q.x);
      for (const t of shown) if (!half.has(t.id)) half.set(t.id, tags.current.get(t.id)!.offsetWidth / 2);
      // boats lie closer together than their tags are wide, so tags at one height make room for each other
      for (let turn = 0; turn < 4; turn++) {
        for (let i = 1; i < shown.length; i++) {
          const p = shown[i - 1]!;
          const q = shown[i]!;
          const level = Math.min(1, Math.max(0, (44 - Math.abs(p.y - q.y)) / 14));
          const over = (half.get(p.id)! + half.get(q.id)! + 8 - (q.x - p.x)) * level;
          if (over <= 0) continue;
          p.x -= over / 2;
          q.x += over / 2;
        }
        for (const t of shown) t.x = Math.min(room - half.get(t.id)! - 10, Math.max(half.get(t.id)! + 10, t.x));
      }
      // and none of them covers what is written over the water
      for (const t of shown) if (t.x - half.get(t.id)! < words.right + 8) t.y = Math.max(t.y, words.bottom + 38);
      for (const t of all) {
        const e = tags.current.get(t.id);
        if (e) e.style.transform = `translate3d(${t.x}px,${t.y}px,0) translate(-50%,-100%)`;
      }
    }, NARROW);
    boats.current = b;
    b.down = latest.current.down;
    stage.addHoard({ w: 9, l: 6, r: 0.31, spread: 2.9 });
    if (lay) stage.hoard!.set(lay, true);
    const measure = () => {
      half.clear();
      words = { right: 0, bottom: 0 };
      const r = el.getBoundingClientRect();
      for (const e of el.querySelectorAll("[data-words] > *")) {
        const q = document.createRange();
        q.selectNodeContents(e);
        const w = q.getBoundingClientRect();
        if (w.width) words = { right: Math.max(words.right, w.right - r.left), bottom: Math.max(words.bottom, w.bottom - r.top) };
      }
    };
    again.current = measure;
    void document.fonts.ready.then(measure);
    const layout = () => {
      const r = el.getBoundingClientRect();
      room = r.width;
      measure();
      const wide = r.width / r.height > 1.9;
      stage.resize(r.width, r.height);
      const v = wide ? { x: 0, y: 4.2, z: 13, lx: 0, ly: 1.5, lz: -2, fov: 25 } : { x: 0, y: 5.2, z: 14, lx: 0, ly: 1.7, lz: -2, fov: 32 };
      Object.assign(stage.view, v);
      // from the camera to where the boats wait, and what it sees there
      const far = v.z + 3.1;
      b.moor(r.width < 640 ? NARROW : places(Math.tan((v.fov * Math.PI) / 360) * far * (r.width / r.height)));
      stage.hoard!.at.set(0, wide ? -1.55 : 0.1);
      stage.cut();
    };
    layout();
    b.sync(latest.current.open, latest.current.fate);
    const ro = new ResizeObserver(() => {
      layout();
      b.sync(latest.current.open, latest.current.fate);
    });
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
    stage.up = () => setReady(true);
    stage.tired = () => {
      setReady(false);
      stage.stop();
    };
    if (import.meta.env.DEV) Object.assign(window, { harbour: stage });
    return () => {
      ro.disconnect();
      io.disconnect();
      el.removeEventListener("pointermove", move);
      stage.dispose();
      boats.current = null;
    };
  }, []);

  useEffect(() => {
    const b = boats.current;
    if (!b) return;
    b.down = down;
    b.sync(open, fate);
    again.current();
  }, [open, down, fate]);

  useEffect(() => {
    const hoard = boats.current?.stage.hoard;
    if (!hoard || usdc < 0) return;
    const now = { USDC: usdc, XLM: xlm };
    if (!lay) hoard.set(now, true);
    // give the page a moment to appear before anything moves in it
    const id = lay ? window.setTimeout(() => hoard.set(now), 900) : 0;
    lay = now;
    return () => window.clearTimeout(id);
  }, [usdc, xlm]);

  useEffect(() => {
    if (boats.current) boats.current.stage.nightTarget = theme === "dark" ? 1 : 0;
  }, [theme]);

  return (
    <div ref={box} className={cn("@container relative isolate overflow-clip rounded-[18px] bg-aqua dark:bg-[#0a4a54]", className)}>
      <canvas ref={canvas} aria-hidden className={cn("absolute inset-0 size-full transition-opacity duration-700", ready ? "opacity-100" : "opacity-0")} />
      {(onPick ? open.slice(0, MOST) : []).map((a) => (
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
          {a.tool === "sign" || a.tool === "write" ? TOOL_NAME[a.tool] : (<><span className="hidden @[560px]:inline">{TOOL_NAME[a.tool]} </span>{hull(a)}</>)}
        </button>
      ))}
      {children}
    </div>
  );
}
