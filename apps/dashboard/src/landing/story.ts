// What happens on the water while you scroll. The camera follows one list of shots, so
// nothing on this page ever cuts: every section starts where the one before it ended.
import * as THREE from "three";

import { SHEET_H, SHEET_W } from "@/scene/boat";
import { letter, type Lettering } from "@/scene/sign";
import { Stage, type View } from "@/scene/stage";
import type { Vessel } from "@/scene/vessel";

import { NEVER, REQUESTS, TOOLS } from "./copy";
import { ui } from "./ui";

export const ACTS = ["hero", "read", "tools", "tide", "never", "horn", "begin"] as const;
export type Act = (typeof ACTS)[number];

interface Shot {
  /** what the camera looks at */
  x: number;
  y: number;
  z: number;
  /** how far away it is, and from which side */
  d: number;
  pitch: number;
  yaw: number;
  fov: number;
}

const clamp = (v: number, a = 0, b = 1) => Math.max(a, Math.min(b, v));
const mix = (a: number, b: number, t: number) => a + (b - a) * t;
const ease = (t: number) => t * t * (3 - 2 * t);
/** progress of t through [a, b], eased */
const span = (t: number, a: number, b: number) => ease(clamp((t - a) / (b - a)));

const shot = (x: number, y: number, z: number, d: number, pitch: number, yaw = 0, fov = 32): Shot => ({ x, y, z, d, pitch, yaw, fov });

/** Where the boat waits, behind the chain. */
const WAIT = { x: 1.15, z: -2.7, heading: -1.05 };
const STATION = (i: number) => -15 - i * 11;

/** [act + progress, wide screen, tall screen] */
const SHOTS: Array<[number, Shot, Shot]> = [
  [0, shot(0, 0.1, -1, 12.5, 19.6), shot(0, 0.2, 0.7, 19, 27, 0, 34)],
  [0.35, shot(0.1, 0.2, -1.1, 12, 19), shot(0.3, 0.3, 0.2, 18, 26, 0, 34)],
  [1.0, shot(1.6, 1.9, -2.7, 8.4, 9), shot(1.15, 2.4, -2.7, 10.5, 9, 0, 34)],
  [1.18, shot(2.35, 2.35, -2.7, 7.2, 6), shot(1.15, 4.1, -2.7, 9.6, 2, 0, 34)],
  [1.8, shot(2.35, 2.35, -2.7, 7.2, 6), shot(1.15, 4.1, -2.7, 9.6, 2, 0, 34)],
  [1.96, shot(1.2, 0.9, -2.7, 9.5, 20), shot(1.0, 0.8, -2.7, 14, 24, 0, 34)],
  [2.1, shot(0, 0, STATION(0), 14, 47, -7), shot(0, 0, STATION(0) + 1.4, 21, 56, -5, 34)],
  [2.28, shot(0, 0, STATION(1), 14, 47, 7), shot(0, 0, STATION(1) + 1.4, 21, 56, 5, 34)],
  [2.46, shot(0, 0, STATION(2), 14, 47, -7), shot(0, 0, STATION(2) + 1.4, 21, 56, -5, 34)],
  [2.64, shot(0, 0, STATION(3), 14, 47, 7), shot(0, 0, STATION(3) + 1.4, 21, 56, 5, 34)],
  [2.82, shot(0, 0, STATION(4), 14, 47, 0), shot(0, 0, STATION(4) + 1.4, 21, 56, 0, 34)],
  [2.92, shot(0, 0, STATION(4), 14, 44, 0), shot(0, 0, STATION(4) + 1.4, 21, 52, 0, 34)],
  [3.14, shot(0, 0, -0.2, 17, 33), shot(0, 0, 0.6, 26, 42, 0, 34)],
  [3.9, shot(0, 0, -0.2, 17, 33), shot(0, 0, 0.6, 26, 42, 0, 34)],
  [4.14, shot(1.6, 3.1, -6, 13, 0.5, 14), shot(0.6, 4.0, -6, 17, 1, 8, 36)],
  [4.92, shot(1.2, 3.0, -6, 12.4, 0.5, 9), shot(0.5, 3.9, -6, 16, 1, 6, 36)],
  [5.42, shot(17, 0, 6, 226, 60, 0), shot(-22, 0, 44, 330, 68, 0, 34)],
  [5.92, shot(17, 0, 6, 212, 56, 0), shot(-22, 0, 44, 318, 66, 0, 34)],
  [6.55, shot(0, 0.2, 12, 15, 40), shot(0, 0.2, 12, 21, 50, 0, 34)],
  [7, shot(0, 0.2, 12, 14.4, 38), shot(0, 0.2, 12, 20.4, 49, 0, 34)],
];

const K: Array<keyof Shot> = ["x", "y", "z", "pitch", "yaw", "fov"];

function lerpShot(a: Shot, b: Shot, t: number): Shot {
  const o = { ...a };
  for (const k of K) o[k] = mix(a[k], b[k], t);
  // distance is felt in ratios, not metres
  o.d = Math.exp(mix(Math.log(a.d), Math.log(b.d), t));
  return o;
}

function toView(s: Shot, v: View) {
  const p = (s.pitch * Math.PI) / 180;
  const y = (s.yaw * Math.PI) / 180;
  v.lx = s.x;
  v.ly = s.y;
  v.lz = s.z;
  v.x = s.x + s.d * Math.sin(y) * Math.cos(p);
  v.y = s.y + s.d * Math.sin(p);
  v.z = s.z + s.d * Math.cos(y) * Math.cos(p);
  v.fov = s.fov;
}

export interface CardRect {
  x: number;
  y: number;
  w: number;
  h: number;
  o: number;
}

type Words = { key: string; l: Lettering };

export class Story {
  /** page offsets of the acts, filled in by measure() */
  private at: Array<{ top: number; len: number }> = [];
  private s = 0;
  private portrait = 0;
  private demo: Vessel;
  private crew: Vessel[] = [];
  private since = 0;
  private words = new Map<string, Words>();
  private wordsNow = "";
  private tall: boolean | null = null;
  baseNight = 0;
  onCard: ((r: CardRect) => void) | null = null;
  onHorn: ((p: Record<string, { x: number; y: number }>, o: number) => void) | null = null;
  private view: View = { x: 0, y: 0, z: 0, lx: 0, ly: 0, lz: 0, fov: 32 };
  private hint = 0;
  private flow = 0;

  constructor(
    readonly stage: Stage,
    private reduced: boolean,
  ) {
    const r = REQUESTS[0]!;
    this.demo = stage.addVessel({ title: r.hull, lines: [r.to, r.agent] });
    this.demo.scale = 1.15;
    this.demo.sheetQuat.setFromAxisAngle(new THREE.Vector3(1, 0, 0), -Math.PI / 2);
    for (const t of TOOLS) {
      const v = stage.addVessel({ title: t.hull, lines: ["pera", t.word.toLowerCase()] });
      v.visible = false;
      this.crew.push(v);
    }
    this.demo.place(WAIT.x - 4, -17, 0.4);
    this.arrive();
    stage.director = (dt, t) => this.tick(dt, t);
  }

  /** Read where the sections are. */
  measure(els: Array<HTMLElement | null>) {
    const vh = window.innerHeight;
    this.at = els.map((e) => {
      const b = e?.getBoundingClientRect();
      return { top: (b?.top ?? 0) + window.scrollY, len: Math.max(1, (b?.height ?? vh) - 0) };
    });
    const aspect = window.innerWidth / vh;
    this.portrait = clamp((1.5 - aspect) / (1.5 - 0.5));
    const tall = aspect < 0.85;
    if (tall !== this.tall) {
      this.tall = tall;
      this.words.clear();
      this.stage.setWords(tall ? ["Nothing", "passes"] : ["Nothing passes"], ["without you."]);
      this.wordsNow = "hero";
    }
  }

  jump() {
    this.s = this.scrollPos();
    this.aim(this.s);
    this.stage.cut();
  }

  /** act index + progress through it */
  private scrollPos(): number {
    const y = window.scrollY;
    for (let i = this.at.length - 1; i >= 0; i--) {
      const a = this.at[i]!;
      if (y >= a.top - 1) {
        const last = i === this.at.length - 1;
        return i + clamp((y - a.top) / (last ? Math.max(1, a.len - window.innerHeight) : a.len));
      }
    }
    return 0;
  }

  private aim(s: number) {
    let i = 0;
    while (i < SHOTS.length - 2 && s >= SHOTS[i + 1]![0]) i++;
    const [s0, w0, t0] = SHOTS[i]!;
    const [s1, w1, t1] = SHOTS[i + 1]!;
    const t = ease(clamp((s - s0) / (s1 - s0)));
    const sh = lerpShot(lerpShot(w0, w1, t), lerpShot(t0, t1, t), this.portrait);
    toView(sh, this.view);
    Object.assign(this.stage.view, this.view);
  }

  // the visitor's side of the hero ---------------------------------------------------------

  approve() {
    if (ui.get().phase !== "waiting") return;
    ui.set({ phase: "opening" });
    this.since = 0;
    this.hint = 0;
  }

  reject() {
    if (ui.get().phase !== "waiting") return;
    ui.set({ phase: "rejected" });
    this.since = 0;
    this.demo.restHeading = null;
    this.demo.sailTo(6, -30, 2.4);
  }

  lean(on: boolean) {
    this.hint = on && ui.get().phase === "waiting" ? 0.16 : 0;
  }

  /** The visitor is coming in: drop the chain and lean over it. */
  letIn() {
    this.entering = true;
  }

  pull() {
    ui.set({ pulled: true });
  }

  private next(skipRefused = false) {
    let n = (ui.get().request + 1) % REQUESTS.length;
    if (skipRefused && REQUESTS[n]!.refused) n = (n + 1) % REQUESTS.length;
    const r = REQUESTS[n]!;
    ui.set({ request: n, phase: "arriving" });
    this.demo.boat.reprint({ title: r.hull, lines: [r.to, r.agent] });
    this.demo.place(n % 2 ? 6 : -5, -24, n % 2 ? -0.3 : 0.3);
    this.arrive();
  }

  private arrive() {
    this.since = 0;
    const r = REQUESTS[ui.get().request]!;
    this.demo.restHeading = WAIT.heading;
    if (r.refused) this.demo.sailTo(2.4, -8.5, 2.6);
    else this.demo.sailTo(WAIT.x, WAIT.z, 3);
  }

  private play(dt: number, s: number) {
    const phase = ui.get().phase;
    const r = REQUESTS[ui.get().request]!;
    this.since += dt;
    const away = s > 0.3; // the page has moved on: only waiting boats matter now
    if (phase === "arriving") {
      if (r.refused && (away || this.demo.pos.y > -9.2)) {
        if (away) return this.next(true);
        ui.set({ phase: "refused" });
        this.since = 0;
        this.demo.restHeading = null;
        this.demo.sailTo(-9, -30, 2.4);
      } else if (this.demo.pos.distanceTo(this.demo.goal) < 0.9) {
        ui.set({ phase: "waiting" });
        this.since = 0;
      } else if (away) this.demo.sailTo(WAIT.x, WAIT.z, 7);
    } else if (phase === "opening") {
      if (this.since > 0.55 && this.demo.goal.y < 0) {
        this.demo.restHeading = null;
        this.demo.sailTo(-0.7, 19, 3.1);
      }
      if (this.demo.pos.y > 1.2) ui.set({ phase: "passed" });
    } else if (phase === "passed") {
      if (this.demo.pos.y > 14 || (away && this.demo.pos.y > 9)) this.next(away);
    } else if (phase === "rejected" || phase === "refused") {
      if (this.since > (phase === "refused" ? 6 : 3.4) || away) this.next(away);
    }
  }

  // ---------------------------------------------------------------------------------------

  private setWords(key: string, lines: string[]) {
    if (this.wordsNow === key) return;
    let w = this.words.get(key);
    if (!w) {
      w = { key, l: letter(lines, 760, 2048) };
      this.words.set(key, w);
    }
    this.stage.swapWords(w.l);
    this.wordsNow = key;
  }

  /** Words are drawn on the CPU; do it once the first picture is up, not in the middle of a scroll. */
  warm() {
    const jobs: Array<[string, string[]]> = [...TOOLS.map((t): [string, string[]] => [t.word, [t.word]]), ...Array.from({ length: 8 }, (_, d): [string, string[]] => [`d${d}`, [d === 1 ? "1 day" : `${d} days`]]), ["pera", ["pera"]]];
    const idle = window.requestIdleCallback ?? ((f: () => void) => window.setTimeout(f, 60));
    const step = () => {
      const j = jobs.shift();
      if (!j) return;
      if (!this.words.has(j[0])) this.words.set(j[0], { key: j[0], l: letter(j[1], 760, 2048) });
      idle(step);
    };
    idle(step);
  }

  private tick(dt: number, t: number) {
    const st = this.stage;
    const goal = this.scrollPos();
    this.s = this.reduced ? goal : this.s + (goal - this.s) * (1 - Math.exp(-dt * 9));
    const s = this.s;
    this.aim(s);
    const P = this.portrait;
    const act = Math.floor(s);
    const p = s - act;

    // light: the refusals happen at night, whatever the theme
    const dusk = span(s, 3.92, 4.12) * (1 - span(s, 4.98, 5.25));
    st.nightTarget = Math.max(this.baseNight, dusk);
    ui.set({ dusk: dusk > 0.5 });
    st.map = span(s, 4.96, 5.36) * (1 - span(s, 6.02, 6.45));
    st.sway = s < 5 ? 1 : 0.2 + st.map * 6;

    // hero words
    const up = 1 - span(s, 0.08, 0.5);
    st.words.above = up;
    const tallHero = this.tall;
    this.play(dt, s);

    // the sheet ----------------------------------------------------------------------------
    const phase = ui.get().phase;
    const open = span(s, 0.62, 1.16) * (1 - span(s, 1.83, 1.96));
    const canOpen = phase === "waiting" && this.demo.pos.distanceTo(this.demo.goal) < 1.2;
    this.demo.open = canOpen ? open : Math.max(0, this.demo.open - dt * 2);
    this.demo.sheetAt.set(mix(1.05, 1.15, P), mix(2.35, 5.0, P), WAIT.z);
    if (act === 1) ui.set({ line: clamp(Math.floor(((p - 0.22) / 0.56) * 4), 0, 3) });
    if (this.onCard) {
      const o = canOpen ? span(s, 1.13, 1.2) * (1 - span(s, 1.8, 1.84)) : 0;
      const c = this.demo.sheetAt;
      const a = st.project(c.x - (SHEET_W / 2) * 1.15, c.y + (SHEET_H / 2) * 1.15, c.z);
      const b = st.project(c.x + (SHEET_W / 2) * 1.15, c.y - (SHEET_H / 2) * 1.15, c.z);
      this.onCard({ x: a.x, y: a.y, w: b.x - a.x, h: b.y - a.y, o });
    }

    // the chain ----------------------------------------------------------------------------
    let chain = this.hint;
    if (phase === "opening" || (phase === "passed" && this.demo.pos.y < 3.4)) chain = 1;
    if (s > 1.9 && s < 2.5) chain = 1;
    if (s > 1.9 && phase === "waiting" && s < 2) this.approve();

    // the five tools -----------------------------------------------------------------------
    const tools = s > 1.95 && s < 3.1;
    if (tools) {
      const f = clamp((s - 2.1) / 0.18, 0, 4);
      const i = Math.round(f);
      ui.set({ tool: i });
      const off = Math.abs(f - i);
      if (s > 2.0) this.setWords(TOOLS[i]!.word, [TOOLS[i]!.word]);
      const k = (1 - span(off, 0.2, 0.42)) * span(s, 2.0, 2.09) * (1 - span(s, 2.9, 2.97));
      st.words.below = s > 2.0 ? k : 0;
      const h = mix(2.75, 2.7, P);
      const ratio = this.words.get(TOOLS[i]!.word)?.l.ratio ?? 2;
      const w = Math.min(h * ratio * 0.92, mix(9.6, 5.1, P));
      st.placeBelow(mix(0.9, 0, P), STATION(i) + mix(0.75, 1.3, P), w, 1.32);
      this.crew.forEach((v, j) => {
        v.visible = true;
        v.scale = 1.3;
        const x = mix([1.9, 2.9, 2.2, 3.1, 2.4][j]!, [0.9, -0.9, 0.8, -0.8, 0.4][j]!, P);
        if (v.pos.y > -8 || v.pos.y < -70) v.place(x + 0.8, STATION(j) - 3, 0.6);
        v.restHeading = (j % 2 ? -1 : 1) * 1.0;
        v.sailTo(x, STATION(j) - mix(2.6, 2.3, P) + Math.sin(t * 0.4 + j) * 0.4, 1.4);
      });
    }

    // the tide -----------------------------------------------------------------------------
    if (s >= 3.1 && s < 4.0) {
      const q = clamp((p - 0.16) / 0.52);
      const days = Math.max(0, Math.ceil(7 * (1 - q) - 1e-6));
      const pulled = ui.get().pulled;
      ui.set({ days: act === 3 ? days : 7 });
      const down = p > 0.06 && days > 0 && !pulled;
      chain = down ? 1 : 0;
      const label = pulled ? days : days;
      this.setWords(`d${label}`, [label === 1 ? "1 day" : `${label} days`]);
      st.words.below = span(s, 3.1, 3.18) * (1 - span(s, 3.9, 3.97));
      st.placeBelow(0, mix(3.7, 3.4, P), mix(7.6, 5.4, P), 1.55);
      // boats pass on their own while the chain is down, and queue up when it is not
      this.flow += dt;
      this.crew.forEach((v, j) => {
        v.visible = true;
        v.scale = 1.05;
        if (!v.visible) return;
        const lane = [-3.4, 1.2, -0.9, 3.6, -2.2][j]! * mix(1, 0.5, P);
        if (v.pos.y < -30 || v.pos.y > 13 || Math.abs(v.pos.x) > 8) v.place(lane, -9 - j * 4.2, 0);
        v.restHeading = 0.5 - j * 0.3;
        const inside = v.pos.y > 0.4;
        if (down || inside) v.sailTo(lane * 0.8, 15, 2.7);
        else v.sailTo(lane, -2.2 - [0, 1, 3.4, 0.4, 2][j]!, 2.7);
      });
    } else if (s < 2.95 || s >= 4) {
      if (ui.get().pulled && (s < 2.9 || s > 4.1)) ui.set({ pulled: false });
    }

    // the refusals -------------------------------------------------------------------------
    if (s >= 4 && s < 5) {
      const i = clamp(Math.floor((p - 0.12) / 0.13), 0, NEVER.length - 1);
      ui.set({ never: i });
      st.words.below = 0;
      this.crew.forEach((v, j) => {
        // two boats take turns: the one that is asking, and the one that has just been sent off
        v.visible = j < 2;
        if (!v.visible) return;
        const mine = i % 2 === j;
        const n = mine ? i : i - 1;
        if (n >= 0 && this.slipOf[j] !== n) {
          this.slipOf[j] = n;
          v.boat.reprint({ title: NEVER[n]!.hull, lines: ["refused"] });
          v.place(mix(3.5, 1.5, P) + (j ? 1.5 : 0), -24, 0);
        }
        v.scale = 1.25;
        v.restHeading = -0.9;
        const far = p < 0.1 || !mine;
        if (far) v.sailTo(j ? 16 : 13, -26, 3);
        else v.sailTo(mix(3.4, 0.9, P), -5.4, 4.2);
      });
    } else if (s < 3.9 && this.slipOf[0] !== -1) {
      this.slipOf.fill(-1);
      this.crew.forEach((v, j) => v.boat.reprint({ title: TOOLS[j]!.hull, lines: ["pera", TOOLS[j]!.word.toLowerCase()] }));
    }

    // the harbour, seen from above ----------------------------------------------------------
    if (s >= 5 && s < 6.2) {
      st.words.below = 0;
      this.crew.forEach((v) => (v.visible = false));
    }
    if (this.onHorn) {
      const o = span(s, 5.36, 5.46) * (1 - span(s, 5.96, 6.06));
      this.onHorn(
        {
          chain: st.project(3, 1, -1),
          pera: st.project(mix(-62, -58, P), 6, mix(6, -14, P)),
          horn: st.project(-30, 0, 62),
          city: st.project(66, 6, 54),
          bosphorus: st.project(-48, 0, -108),
        },
        o,
      );
    }

    // home ---------------------------------------------------------------------------------
    if (s >= 6.2) {
      this.setWords("pera", ["pera"]);
      st.words.below = span(s, 6.35, 6.6);
      st.placeBelow(0, mix(12.6, 14.6, P), mix(9.5, 5.2, P), 1.35);
      chain = 0;
      this.crew.forEach((v, j) => {
        v.visible = j === 0;
        if (j) return;
        if (this.slipOf[0] !== 99) {
          this.slipOf[0] = 99;
          v.boat.reprint({ title: "yours", lines: ["pera"] });
        }
        v.scale = mix(1.1, 0.72, P);
        if (v.pos.y < 2) v.place(3, 14, 1);
        const a = t * 0.16;
        // on a phone it stays on the word: the small print is right below
        v.sailTo(mix(0, 0.5, P) + Math.sin(a) * mix(5.4, 0.9, P), mix(16.1, 14.9, P) + Math.cos(a) * mix(0.9, 0.2, P), 1.1);
      });
    }

    // hero words under water
    if (s < 1.9) {
      if (this.wordsNow !== "hero") {
        this.stage.swapWords(null);
        this.wordsNow = "hero";
      }
      st.words.below = up;
      this.crew.forEach((v) => (v.visible = false));
      if (tallHero) st.placeWords({ z: -6.4, width: 6.3, lean: 0, stretch: 1 }, { z: 2.05, width: 4.75, stretch: 1.75 });
      else st.placeWords({ z: -9, width: mix(15.4, 12.4, P / 0.6), lean: 0, stretch: 1 }, { z: 1.62, width: mix(7.1, 6.2, P / 0.6), stretch: 1.8 });
    }
    this.demo.visible = s < 2.4;
    if (this.entering) {
      chain = 1;
      st.view.z -= 2.4;
      st.view.y -= 0.5;
    }
    st.chain.target = chain;
    if (!ui.get().ready && t > 40.2) ui.set({ ready: true });
  }

  private entering = false;
  private slipOf = [-1, -1, -1, -1, -1];
}
