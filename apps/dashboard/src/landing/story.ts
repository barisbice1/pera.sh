// What happens on the water while you scroll. The camera follows one list of shots, so
// nothing on this page ever cuts: every section starts where the one before it ended.
//
// Two kinds of things move here. What belongs to the scroll (the sheet, the five tools, the
// chart) is a pure function of `s`, so scrolling back runs it backwards and ends in the same
// picture. What lives on its own clock (the boats that pass, the ones that are turned back)
// has its own crew, and starts from nothing every time its act comes into view.
import * as THREE from "three";

import { markOf } from "@/brand/agents";
import { SHEET_H, SHEET_W, type Slip } from "@/scene/boat";
import type { Note } from "@/scene/note";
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
/** Where the five boats lie side by side. */
const ROW = -16;

/** Boats at anchor in the strait, north of the chain: x, z, heading. */
const OUTSIDE = [
  [6, -17, -0.5],
  [-3, -30, 0.4],
  [13, -36, -0.9],
  [-9, -46, 0.2],
  [4, -56, -0.2],
] as const;

/** [act + progress, wide screen, tall screen] */
const SHOTS: Array<[number, Shot, Shot]> = [
  [0, shot(0, 0.1, -1, 12.5, 19.6), shot(0, 0.2, 0.7, 19, 27, 0, 34)],
  [0.35, shot(0.1, 0.2, -1.1, 12, 19), shot(0.3, 0.3, 0.2, 18, 26, 0, 34)],
  [1.0, shot(1.6, 1.9, -2.7, 8.4, 9), shot(1.15, 3.35, -2.7, 9.8, 7, 0, 34)],
  [1.18, shot(2.35, 2.35, -2.7, 7.2, 6), shot(1.15, 4.26, -2.7, 8.3, 2, 0, 34)],
  [1.74, shot(2.35, 2.35, -2.7, 7.2, 6), shot(1.15, 4.26, -2.7, 8.3, 2, 0, 34)],
  [1.93, shot(1.2, 0.9, -2.7, 9.5, 20), shot(1.0, 0.8, -2.7, 14, 24, 0, 34)],
  [2.18, shot(0, 0, ROW, 17, 40), shot(0, 0, ROW, 22, 58, 0, 34)],
  [2.84, shot(0, 0, ROW + 0.8, 16.6, 38), shot(0, 0, ROW + 0.6, 21.6, 57, 0, 34)],
  [3.18, shot(0, 0, -0.2, 17, 33), shot(0, 0, 0.6, 26, 42, 0, 34)],
  [3.84, shot(0, 0, -0.2, 17, 33), shot(0, 0, 0.6, 26, 42, 0, 34)],
  [4.2, shot(0.4, 2.0, -4, 13.5, 6.5, 9), shot(0.2, 2.6, -4, 18.5, 8, 6, 36)],
  [4.86, shot(0.2, 1.9, -4, 12.9, 6, 4), shot(0, 2.5, -4, 17.8, 7.5, 3, 36)],
  [5.4, shot(17, 0, 6, 371, 60, 0, 19.8), shot(-15, 0, 42, 520, 68, 0, 22)],
  [5.92, shot(17, 0, 6, 348, 56, 0, 19.8), shot(-15, 0, 42, 500, 66, 0, 22)],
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

/** What is printed on a boat: the request on the hull, and on the sail who sent it. */
const slipFor = (o: { hull: string; agent: string; note?: Note }): Slip => ({ title: o.hull, lines: [o.agent], mark: markOf(o.agent), note: o.note });
/** From here on the hero is behind you. */
const AWAY = 0.42;
const FACING = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), -Math.PI / 2);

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
  /** the boat of the hero, which opens into the sheet */
  private demo: Vessel;
  /** the five tools, each lying over its own column */
  private tools: Vessel[] = [];
  /** boats that come and go by themselves */
  private crew: Vessel[] = [];
  /** the one that is yours, at the end */
  private mine: Vessel;
  private since = 0;
  private words = new Map<string, Words>();
  private wordsNow = "";
  private tall: boolean | null = null;
  /** the open water of the last act, between the button and the steps: middle, width, length */
  private open = { z: 13, w: 11, l: 5 };
  /** a phone on its side: wide, with hardly any height */
  private low = false;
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
    this.demo = stage.addVessel(slipFor(r));
    this.demo.scale = 1.15;
    const hidden = (slip: Slip) => {
      const v = stage.addVessel(slip);
      v.visible = false;
      return v;
    };
    this.tools = TOOLS.map((t) => hidden(slipFor(t)));
    this.crew = TOOLS.map((t) => hidden(slipFor(t)));
    this.mine = hidden({ title: "yours", lines: ["pera"] });
    this.demo.place(WAIT.x - 4, -17, 0.4);
    this.arrive();
    stage.addLand(window.innerWidth < 700);
    stage.addHoard({ w: 6.4, l: 5.4, r: 0.225, spread: 1.9 }).set(this.money, true);
    stage.director = (dt, t) => this.tick(dt, t);
    stage.settled = () => {
      if (!this.onCard) return;
      const c = this.demo.boat.group.position;
      const k = stage.zoomAt(c.x, c.y, c.z) * this.demo.scale;
      const m = stage.project(c.x, c.y, c.z);
      const w = SHEET_W * k;
      const h = SHEET_H * k;
      this.onCard({ x: m.x - w / 2, y: m.y - h / 2, w, h, o: this.ink });
    };
  }

  /** Read where the sections are. */
  measure(els: Array<HTMLElement | null>) {
    const vh = window.innerHeight;
    this.at = els.map((e) => {
      const b = e?.getBoundingClientRect();
      return { top: (b?.top ?? 0) + window.scrollY, len: Math.max(1, (b?.height ?? vh * 2) - vh) };
    });
    this.berths = Array.from(document.querySelectorAll<HTMLElement>("[data-berth]")).map((e) => {
      // where it is while its act is pinned to the top of the window
      let x = e.offsetWidth / 2;
      let y = e.offsetHeight * (window.innerWidth > vh ? 0.62 : 0.5);
      for (let n: HTMLElement | null = e; n && !n.hasAttribute("data-pin"); n = n.offsetParent as HTMLElement | null) {
        x += n.offsetLeft;
        y += n.offsetTop;
      }
      return { x, y, w: e.offsetWidth, h: e.offsetHeight };
    });
    const aspect = window.innerWidth / vh;
    this.portrait = clamp((1.5 - aspect) / (1.5 - 0.5));
    const tall = aspect < 0.85;
    this.low = vh <= 540 && aspect >= 1.5;
    this.clearing(aspect);
    if (tall !== this.tall) {
      this.tall = tall;
      this.words.clear();
      this.stage.setWords(tall ? ["Nothing", "passes"] : ["Nothing passes"], ["without you."]);
      this.wordsNow = "hero";
    }
  }

  /** The last word lies in whatever water the page leaves free, so ask the page how much that is. */
  private clearing(aspect: number) {
    const from = document.querySelector<HTMLElement>("[data-open-from]");
    const to = document.querySelector<HTMLElement>("[data-open-to]");
    const h = (from?.offsetParent as HTMLElement | null)?.offsetHeight;
    if (!from || !to || !h) return;
    const [, wide, tall] = SHOTS[SHOTS.length - 1]!;
    const sh = lerpShot(wide, tall, this.portrait);
    const pitch = (sh.pitch * Math.PI) / 180;
    const half = Math.tan((sh.fov * Math.PI) / 360);
    const up = sh.y + sh.d * Math.sin(pitch);
    const back = sh.z + sh.d * Math.cos(pitch);
    /** where the water is, seen at this height of the window */
    const at = (y: number) => back - up / Math.tan(pitch + Math.atan((y / h - 0.5) * 2 * half));
    const pad = Math.min(24, h * 0.02);
    const far = at(from.offsetTop + from.offsetHeight + pad);
    const near = at(to.offsetTop - pad);
    const z = (far + near) / 2;
    const w = 2 * Math.hypot(up, back - z) * half * aspect;
    this.open = { z, w, l: near - far };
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
        return i + clamp((y - a.top) / a.len);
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
    if (this.low) {
      const hero = 1 - span(s, 0.3, 0.9);
      const read = span(s, 0.7, 1.15) * (1 - span(s, 1.74, 1.95));
      const tide = span(s, 2.9, 3.2) * (1 - span(s, 3.84, 4.1));
      sh.d *= 1 + hero * 0.2 - read * 0.12;
      sh.y += hero * 0.5 + read * 0.22 + tide * 1.25;
    }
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
    this.turnAway();
  }

  /** You signed, so now it moves: a coin of what is paid leaves the floor, and what comes back sinks to it. */
  private spend(note: Note) {
    const m = this.money;
    m[note.out] = Math.max(8, m[note.out] - 1);
    if (note.back) m[note.back] = Math.min(40, m[note.back] + 1);
    this.stage.hoard?.set(m);
  }

  /** Off along the chain and out of the picture, clear of the letters behind it. */
  private turnAway() {
    this.demo.restHeading = null;
    this.demo.sailTo(-this.edge(-4.4) - 5, -4.4, 3);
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

  private next() {
    const n = (ui.get().request + 1) % REQUESTS.length;
    const r = REQUESTS[n]!;
    ui.set({ request: n, phase: "arriving" });
    this.demo.boat.reprint(slipFor(r));
    this.demo.place(n % 2 ? 6 : -5, -24, n % 2 ? -0.3 : 0.3);
    this.arrive();
  }

  /** In through the letters without stopping, up to the chain. */
  private arrive() {
    this.since = 0;
    this.demo.restHeading = WAIT.heading;
    this.demo.sailTo(WAIT.x, WAIT.z, 3);
  }

  private play(dt: number) {
    const phase = ui.get().phase;
    const r = REQUESTS[ui.get().request]!;
    this.since += dt;
    if (phase === "arriving") {
      if (this.demo.pos.distanceTo(this.demo.goal) < 0.9) {
        ui.set({ phase: r.refused ? "refused" : "waiting" });
        this.since = 0;
        this.stage.chain.push(WAIT.x, 0.008);
      }
    } else if (phase === "opening") {
      if (this.since > 0.55 && this.demo.goal.y < 0) {
        this.demo.restHeading = null;
        this.demo.sailTo(-0.7, 19, 3.1);
      }
      if (this.demo.pos.y > 1.2) {
        ui.set({ phase: "passed" });
        this.owed = r.note ?? null;
      }
    } else if (phase === "passed") {
      // once the boat no longer hides it
      if (this.owed && this.demo.pos.y > 6.5) {
        this.spend(this.owed);
        this.owed = null;
      }
      if (this.demo.pos.y > 14) this.next();
    } else if (phase === "refused") {
      if (this.since > 2.2 && this.demo.restHeading !== null) this.turnAway();
      if (this.since > 7) this.next();
    } else if (phase === "rejected") {
      if (this.since > 4.2) this.next();
    }
  }

  /** The page has moved on to the sheet: whatever was going on in the hero, one boat waits at the chain. */
  private hold(s: number) {
    const { phase, request } = ui.get();
    const v = this.demo;
    if (phase !== "waiting") {
      let n = request;
      while (REQUESTS[n]!.refused) n = (n + 1) % REQUESTS.length;
      if (n !== request) v.boat.reprint(slipFor(REQUESTS[n]!));
      ui.set({ phase: "waiting", request: n });
      if (this.hidden(v)) v.place(WAIT.x - 1.4, -9, 0.3);
    }
    if (s < 1.86) {
      // once it is a sheet in the air, where the boat was no longer matters
      if (v.open > 0.97) v.place(WAIT.x, WAIT.z, WAIT.heading);
      v.restHeading = WAIT.heading;
      v.sailTo(WAIT.x, WAIT.z, 7);
      return;
    }
    // signed: over the chain and on toward you
    const g = span(s, 1.9, 2.3);
    v.tow(mix(WAIT.x, -0.7, g), mix(WAIT.z, 17, g), mix(WAIT.heading, -0.12, span(s, 1.86, 2.04)));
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
    const jobs: Array<[string, string[]]> = [...Array.from({ length: 8 }, (_, d): [string, string[]] => [`d${d}`, [d === 1 ? "1 day" : `${d} days`]]), ["pera", ["pera"]]];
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
    if (st.hoard) {
      st.hoard.at.set(mix(0.2, 0, P), mix(1.75, 3.3, P));
      // further on the page writes on this water, and coins under writing make neither easier to read
      st.hoard.on = 1 - span(s, 1.3, 1.95);
    }
    const act = Math.floor(s);
    const p = s - act;
    ui.set({ act });

    // light: the refusals happen at night, whatever the theme
    const dusk = span(s, 3.86, 4.12) * (1 - span(s, 4.94, 5.2));
    st.nightTarget = Math.max(this.baseNight, dusk);
    ui.set({ dusk: dusk > 0.5 });
    st.map = span(s, 4.96, 5.36) * (1 - span(s, 6.02, 6.45));
    st.quiet = 0.62 * span(s, 1.0, 1.25) * (1 - span(s, 3.86, 4.1)) + 0.62 * span(s, 6.2, 6.6);
    st.sway = s < 5 ? 1 : 0.2 + st.map * 6;

    // hero words
    const up = 1 - span(s, 0.08, 0.5);
    st.words.above = up;
    const tallHero = this.tall;
    if (s > AWAY) this.hold(s);
    else this.play(dt);

    // the sheet ----------------------------------------------------------------------------
    const phase = ui.get().phase;
    const open = span(s, 0.62, 1.14) * (1 - span(s, 1.76, 1.92));
    this.demo.open = open;
    this.demo.sheetAt.set(mix(1.05, 1.15, P), mix(2.35, 5.0, P), WAIT.z);
    if (act === 1) ui.set({ line: clamp(Math.floor(((p - 0.2) / 0.46) * 4), 0, 3) });
    // the open sheet faces the visitor squarely, so the page can write on it
    this.demo.sheetQuat.copy(st.camera.quaternion).multiply(FACING);
    this.ink = span(s, 1.1, 1.2) * (1 - span(s, 1.7, 1.78));

    // the chain ----------------------------------------------------------------------------
    let chain = this.hint;
    if (phase === "opening" || (phase === "passed" && this.demo.pos.y < 3.4)) chain = 1;
    // it was in front of the chain when the page moved on, and has to come back over it
    if (s > AWAY && s < 1 && this.demo.pos.y > -1.6) chain = 1;
    if (s > 1.86 && s < 2.5) chain = 1;

    // the five tools: each boat lies over its own column of the page -------------------------
    const on = ui.get().tool;
    this.tools.forEach((v, j) => {
      const b = this.berths[j];
      const here = span(s, 1.94 + j * 0.02, 2.2 + j * 0.02);
      const gone = span(s, 2.86, 3.1);
      const at = b && here > 0 && gone < 1 ? st.under(b.x, b.y) : null;
      // the camera may still be on its way, and then the point under a column means nothing yet
      if (!b || !at || Math.abs(at.z - ROW) > 16) {
        v.visible = false;
        return;
      }
      const size = Math.min(b.w * 0.8, b.h * 1.35) / st.zoomAt(at.x, 0, at.z) / 3.05;
      const x = at.x * (1 + 0.25 * (1 - here));
      const z = at.z - (1 - here) * 13 - gone * 17 + Math.sin(t * 0.5 + j * 1.7) * 0.12;
      // broadside to the visitor wherever it lies, so the print on the hull can be read
      const h = -1.4 - Math.atan2(at.x, 17) + [0, 0.12, -0.06, 0.1, -0.02][j]! + (on === j ? 0.35 : 0);
      const want = size * (on === j ? 1.12 : 1) * Math.min(1, here * 2.5) * (1 - gone);
      if (!v.visible) {
        v.visible = true;
        v.place(x, z, h);
        v.scale = want;
      }
      v.scale += (want - v.scale) * (1 - Math.exp(-dt * 9));
      if (on === j && this.touched !== j) v.nudge(0.9);
      v.tow(x, z, h);
    });
    this.touched = on;

    // the tide -----------------------------------------------------------------------------
    if (s >= 2.93 && s < 4.0) {
      const q = act < 3 ? 0 : clamp((p - 0.2) / 0.5);
      const days = Math.max(0, Math.ceil(7 * (1 - q) - 1e-6));
      const pulled = ui.get().pulled;
      ui.set({ days: act === 3 ? days : 7 });
      this.haunting = false;
      const down = (act < 3 || p > 0.06) && days > 0 && !pulled;
      chain = down ? 1 : 0;
      const label = pulled ? days : days;
      this.setWords(`d${label}`, [label === 1 ? "1 day" : `${label} days`]);
      st.words.below = span(s, 3.1, 3.2) * (1 - span(s, 3.86, 3.96));
      if (this.low) st.placeBelow(0, 2.5, 6, 1.35);
      else st.placeBelow(0, mix(3.7, 3.4, P), mix(7.6, 5.4, P), 1.55);
      // boats pass on their own while the chain is down, and queue up when it is not. They come
      // in from the sides, close to the chain: further out they would sail under the words
      const lanes = this.tall ? [-1.7, 1.5] : [-4.2, 0.2, 2.6, -2.2, 4.8];
      const side = this.edge(-2) + 2.6;
      const size = mix(1.1, 0.95, P);
      this.crew.forEach((v, j) => {
        const lane = lanes[j];
        const mine = this.slipOf[j] === -1;
        // one that was turned back a moment ago leaves by the side it is on
        if (v.visible && (lane === undefined || !mine || v.pos.y < -5.5)) {
          v.restHeading = null;
          v.sailTo((v.pos.x < 0 ? -1 : 1) * (side + 6), Math.min(v.pos.y, -4), 8);
          if (this.hidden(v)) v.visible = false;
          return;
        }
        if (lane === undefined || s < 3) return;
        if (!v.visible || v.pos.y > 13) {
          v.visible = true;
          v.scale = size;
          this.print(j, -1);
          const e = lane < 0 ? -1 : 1;
          // the ones with the furthest to go sail in front
          v.place(e * (side + (this.tall ? j * 2 : [1, 0, 1, 0, 2][j]! * 3.6)), -2.2, -e * 1.5);
        }
        v.scale += (size - v.scale) * (1 - Math.exp(-dt * 3));
        v.restHeading = 0.5 - j * 0.3;
        const inside = v.pos.y > 0.4;
        const lined = Math.abs(v.pos.x - lane) < 0.9;
        if ((down && lined) || inside) v.sailTo(lane * (this.tall ? 0.95 : 0.55), 15, 2.9);
        else v.sailTo(lane, -1.9 - (this.tall ? 0 : (j % 3) * 0.35), 3.8);
      });
    } else if (ui.get().pulled && (s < 2.9 || s > 4.1)) ui.set({ pulled: false });
    if (s < 2.93) this.crew.forEach((v) => (v.visible = false));

    // the refusals: boats keep coming on their own clock and the chain keeps turning them back --
    if (s >= 4 && s < 5) {
      st.words.below = 0;
      this.haunt(dt);
    }

    // the harbour, seen from above ----------------------------------------------------------
    if (s >= 4.95 && s < 6.2) {
      chain = 0;
      st.words.below = 0;
      this.haunting = false;
      // the boats at the chain are lost sight of on the way up; from high above, others lie outside
      const near = 1 - span(st.map, 0.08, 0.3);
      const high = span(st.map, 0.5, 0.85);
      this.crew.forEach((v, j) => {
        if (high > 0) {
          const [x, z, h] = OUTSIDE[j]!;
          if (!v.visible || !v.towed) v.place(x, z, h);
          v.visible = true;
          v.scale = [2.2, 1.8, 2.4, 1.7, 2][j]! * high;
          v.tow(x + Math.sin(t * 0.2 + j * 2) * 0.8, z + Math.cos(t * 0.17 + j) * 0.8, h);
        } else if (v.visible) {
          if (v.towed || s > 6 || near < 0.02) v.visible = false;
          else v.scale = Math.min(v.scale, 1.25 * near);
        }
      });
    }
    if (this.onHorn) {
      const o = span(s, 5.36, 5.46) * (1 - span(s, 5.96, 6.06));
      this.onHorn(
        {
          chain: st.project(3, 1, -1),
          pera: st.project(mix(-62, -41, P), 6, mix(6, -8, P)),
          horn: st.project(-30, 0, 62),
          bosphorus: st.project(-48, 0, -108),
        },
        o,
      );
    }

    // home ---------------------------------------------------------------------------------
    if (s >= 6.2) {
      this.haunting = false;
      this.setWords("pera", ["pera"]);
      st.words.below = span(s, 6.35, 6.6);
      st.fitBelow(this.open.z, this.open.w * mix(0.74, 0.88, P), this.open.l);
      chain = 0;
      this.crew.forEach((v) => (v.visible = false));
    }
    const home = span(s, 6.32, 6.62);
    if (home > 0) {
      const a = t * 0.16;
      const x = Math.sin(a) * this.open.w * mix(0.35, 0.3, P);
      const z = this.open.z + this.open.l * (0.12 + Math.cos(a) * 0.14);
      if (!this.mine.visible) this.mine.place(x, z, a + Math.PI / 2);
      this.mine.scale = Math.min(mix(1, 0.72, P), this.open.l * 0.24) * home;
      this.mine.restHeading = null;
      this.mine.sailTo(x, z, 1.1);
    }
    this.mine.visible = home > 0;

    // hero words under water
    if (s < 1.9) {
      if (this.wordsNow !== "hero") {
        this.stage.swapWords(null);
        this.wordsNow = "hero";
      }
      st.words.below = up;
      if (tallHero) st.placeWords({ z: -5.5, width: 6.4, lean: 0.98, stretch: 1.52 }, { z: 2.05, width: 4.75, stretch: 1.75 });
      else st.placeWords({ z: -7, width: mix(14.9, 12, P / 0.6), lean: 1.02, stretch: 2 }, { z: 1.62, width: mix(7.1, 6.2, P / 0.6), stretch: 1.8 });
    }
    this.demo.visible = s < 2.5;
    if (this.entering) {
      chain = 1;
      st.view.z -= 2.4;
      st.view.y -= 0.5;
    }
    st.chain.target = chain;
    if (!ui.get().ready && t > 40.2) ui.set({ ready: true });
  }

  /** Nobody can see it: outside the picture by more than its own size. */
  private hidden(v: Vessel): boolean {
    const p = this.stage.project(v.pos.x, 0.6, v.pos.y);
    const r = 2.4 * v.scale * this.stage.zoomAt(v.pos.x, 0.6, v.pos.y);
    return p.behind || p.x < -r || p.x > window.innerWidth + r || p.y > window.innerHeight + r || p.y < -r;
  }

  /** Half the width of the picture at a depth of the scene. */
  private edge(z: number): number {
    return window.innerWidth / 2 / Math.max(1, this.stage.zoomAt(0, 0, z));
  }

  /** What a boat of the crew carries: a tool's request (-1), or one of the things that are refused. */
  private print(j: number, n: number) {
    if (this.slipOf[j] === n) return;
    this.slipOf[j] = n;
    this.crew[j]!.boat.reprint(slipFor(n < 0 ? TOOLS[j]! : NEVER[n]!));
  }

  private haunt(dt: number) {
    const P = this.portrait;
    const FAR = -13;
    const away = this.edge(FAR) + 2.6;
    if (!this.haunting) {
      this.haunting = true;
      this.turn = this.crew.map((_, j) => ({ state: "leave", wait: j * 3.4, side: j % 2 ? 1 : -1 }));
    }
    this.crew.forEach((v, j) => {
      const g = this.turn[j]!;
      if (j > 1) {
        // the boats of the last act: on their way, then gone
        v.sailTo((v.pos.x < 0 ? -1 : 1) * (away + 5), v.pos.y > 0.4 ? 15 : FAR, 7);
        if (this.hidden(v)) v.visible = false;
        return;
      }
      v.scale += (mix(1.25, 1.1, P) - v.scale) * (1 - Math.exp(-dt * 3));
      g.wait -= dt;
      if (g.state === "leave") {
        v.restHeading = null;
        v.sailTo(g.side * (away + 4), v.pos.y > 0.4 ? 17 : FAR, 4.4);
        if (g.wait > 0 || (v.visible && !this.hidden(v))) return;
        // a narrow page has room for one at a time
        if (this.tall && this.turn[1 - j]!.state !== "leave") return;
        // round again, as somebody else
        const n = (ui.get().never + 1 + j) % NEVER.length;
        this.print(j, n);
        g.side = -g.side;
        v.visible = true;
        v.scale = mix(1.25, 1.1, P);
        v.place(g.side * away, FAR + 1, -g.side * 1.2);
        g.state = "come";
      } else if (g.state === "come") {
        const x = this.tall ? 0.2 : 3.1 * (j ? -1 : 1);
        v.restHeading = j ? 1.2 : -1.2;
        v.sailTo(x, -2.9, 4.6);
        if (v.pos.distanceTo(v.goal) > 0.6) return;
        g.state = "wait";
        g.wait = 2.6;
        this.stage.chain.push(x, 0.012);
        v.nudge(0.35);
      } else if (g.wait < 0) {
        g.state = "leave";
        g.wait = 0;
      }
    });
  }

  private haunting = false;
  /** what lies on the floor of the harbour, in coins */
  private money = { USDC: 26, XLM: 22 };
  private owed: Note | null = null;
  /** how present the writing on the open sheet is */
  private ink = 0;
  private turn: Array<{ state: "leave" | "come" | "wait"; wait: number; side: number }> = [];
  private touched = -1;
  private berths: Array<{ x: number; y: number; w: number; h: number }> = [];
  private entering = false;
  private slipOf = [-1, -1, -1, -1, -1];
}
