// The words that stand over the water. Every letter can move on its own: when a boat comes
// through, the two letters it would have hit slide aside, their neighbours make room, and all
// of them spring back once it has passed.
import * as THREE from "three";

import type { Vessel } from "./vessel";

const FACE = "'Pera Display'";
const ATLAS = 2048;
const EDGE = 14; // clear pixels around a letter, so that small copies of the texture do not bleed

interface Glyph {
  /** the letter's box in the block of text, -0.5 … 0.5 each way */
  x0: number;
  x1: number;
  y0: number;
  y1: number;
  /** its place in the line, without side bearings: what the gap is measured from */
  ink0: number;
  ink1: number;
}
interface Line {
  glyphs: Glyph[];
  first: number;
  y0: number;
  split: number | null;
  /** how far the edges of the gap have moved, and how fast */
  l: { v: number; s: number };
  r: { v: number; s: number };
}
export interface Placed {
  z: number;
  width: number;
  height: number;
  lean: number;
}

const smooth = (a: number, b: number, v: number) => {
  const t = Math.max(0, Math.min(1, (v - a) / (b - a)));
  return t * t * (3 - 2 * t);
};

export class Headline {
  readonly texture: THREE.CanvasTexture;
  readonly geometry = new THREE.BufferGeometry();
  /** width / height of the block */
  readonly ratio: number;
  private lines: Line[] = [];
  private pos: THREE.BufferAttribute;
  private still = false;

  constructor(lines: string[], weight = 760, width = 3072) {
    const c = document.createElement("canvas");
    let g = c.getContext("2d")!;
    const font = (px: number) => `${weight} ${px}px ${FACE}, sans-serif`;
    g.font = font(200);
    const boxes = lines.map((l) => g.measureText(l));
    const widest = Math.max(...boxes.map((b) => b.actualBoundingBoxLeft + b.actualBoundingBoxRight));
    const pad = Math.round(width * 0.018);
    const px = (200 * (width - pad * 2)) / widest;
    const up = (Math.max(...boxes.map((b) => b.actualBoundingBoxAscent)) * px) / 200;
    const down = (Math.max(...boxes.map((b) => b.actualBoundingBoxDescent)) * px) / 200;
    const lead = px * 0.92;
    const height = Math.ceil(up + down + lead * (lines.length - 1) + pad * 2);
    this.ratio = width / height;

    // each letter goes into its own cell; where it stands in the line is remembered
    g.font = font(px);
    const row = Math.ceil(up + down) + EDGE * 2;
    const cells: Array<{ ch: string; ax: number; ay: number; left: number; w: number }> = [];
    let ax = 0;
    let ay = 0;
    let n = 0;
    lines.forEach((text, li) => {
      const total = g.measureText(text).width;
      const base = pad + up + lead * li;
      const line: Line = { glyphs: [], first: n, y0: 0.5 - (base + down) / height, split: null, l: { v: 0, s: 0 }, r: { v: 0, s: 0 } };
      Array.from(text).forEach((ch, i) => {
        if (ch === " ") return;
        const m = g.measureText(ch);
        // the pen's place with kerning: the text so far, less this letter
        const pen = (width - total) / 2 + g.measureText(text.slice(0, i + 1)).width - m.width;
        const left = m.actualBoundingBoxLeft;
        const w = Math.ceil(left + m.actualBoundingBoxRight) + EDGE * 2;
        if (ax + w > ATLAS) {
          ax = 0;
          ay += row;
        }
        cells.push({ ch, ax, ay, left, w });
        const x = pen - left - EDGE;
        line.glyphs.push({
          x0: x / width - 0.5,
          x1: (x + w) / width - 0.5,
          y0: 0.5 - (base + down + EDGE) / height,
          y1: 0.5 - (base - up - EDGE) / height,
          ink0: (x + EDGE) / width - 0.5,
          ink1: (x + w - EDGE) / width - 0.5,
        });
        ax += w;
        n++;
      });
      this.lines.push(line);
    });
    c.width = ATLAS;
    c.height = ay + row;
    g = c.getContext("2d")!;
    g.font = font(px);
    g.fillStyle = "#ffffff";
    for (const k of cells) g.fillText(k.ch, k.ax + EDGE + k.left, k.ay + EDGE + up);
    this.texture = new THREE.CanvasTexture(c);
    this.texture.anisotropy = 16;
    this.texture.minFilter = THREE.LinearMipmapLinearFilter;

    const uv = new Float32Array(n * 8);
    const index: number[] = [];
    cells.forEach((k, i) => {
      const u0 = k.ax / ATLAS;
      const u1 = (k.ax + k.w) / ATLAS;
      const v1 = 1 - k.ay / c.height;
      const v0 = 1 - (k.ay + row) / c.height;
      uv.set([u0, v0, u1, v0, u1, v1, u0, v1], i * 8);
      index.push(i * 4, i * 4 + 1, i * 4 + 2, i * 4, i * 4 + 2, i * 4 + 3);
    });
    this.pos = new THREE.BufferAttribute(new Float32Array(n * 12), 3).setUsage(THREE.DynamicDrawUsage);
    this.geometry.setAttribute("position", this.pos);
    this.geometry.setAttribute("uv", new THREE.BufferAttribute(uv, 2));
    this.geometry.setIndex(index);
    this.write(1);
  }

  /** Make way for whichever boat is about to come through. */
  part(dt: number, at: Placed, boats: Vessel[]) {
    let moving = false;
    for (const line of this.lines) {
      const cos = Math.cos(at.lean);
      const sin = Math.sin(at.lean);
      const foot = (line.y0 + 0.5) * at.height;
      const near = at.z - foot * sin;
      let who: Vessel | null = null;
      let w = 0;
      for (const v of boats) {
        // a line that hangs higher than the sail has nothing to fear
        if (!v.visible || v.open > 0.02 || foot * cos > 1.5 * v.scale) continue;
        const top = Math.min((line.glyphs[0]!.y1 + 0.5) * at.height, (1.5 * v.scale) / cos);
        const far = at.z - top * sin;
        // they open well ahead of the bow and close right behind the stern
        const ahead = (v.vel.y < -0.4 ? v.pos.y - near : far - v.pos.y) - 1.5 * v.scale;
        const behind = (v.vel.y < -0.4 ? far - v.pos.y : v.pos.y - near) - 1.5 * v.scale;
        const k = Math.min(1 - smooth(0.1, 2.1, ahead), 1 - smooth(0, 0.75, behind));
        if (k > w) {
          w = k;
          who = v;
        }
      }
      let tl = 0;
      let tr = 0;
      if (who) {
        const x = who.pos.x / at.width;
        if (line.split === null) {
          // where it will come through, and the nearest place between two letters
          const mid = near - 0.8;
          const ahead = Math.abs(who.vel.y) > 0.2 ? (who.vel.x / who.vel.y) * (mid - who.pos.y) : 0;
          const goal = (who.pos.x + Math.max(-2, Math.min(2, ahead))) / at.width;
          let best = 1e9;
          for (let i = 0; i < line.glyphs.length - 1; i++) {
            const d = Math.abs((line.glyphs[i]!.ink1 + line.glyphs[i + 1]!.ink0) / 2 - goal);
            if (d < best) {
              best = d;
              line.split = i;
            }
          }
        }
        const half = (who.scale * (0.6 + 0.5 * Math.abs(Math.sin(who.heading))) + 0.14) / at.width;
        const a = line.glyphs[line.split!]!.ink1;
        const b = line.glyphs[line.split! + 1]!.ink0;
        tl = w * Math.max(0, a - (x - half));
        tr = w * Math.max(0, x + half - b);
      }
      const n = Math.max(1, Math.ceil(dt * 120));
      for (const [e, goal] of [
        [line.l, tl],
        [line.r, tr],
      ] as const) {
        for (let i = 0; i < n; i++) {
          e.s += ((goal - e.v) * 95 - e.s * 12.5) * (dt / n);
          e.v += e.s * (dt / n);
        }
        if (Math.abs(e.v) + Math.abs(e.s) > 2e-5 || goal > 0) moving = true;
        else e.v = e.s = 0;
      }
      if (!who && line.l.v === 0 && line.r.v === 0) line.split = null;
    }
    if (moving || !this.still) this.write(at.width);
    this.still = !moving;
  }

  private write(width: number) {
    const a = this.pos.array as Float32Array;
    const lift = 0.02 / Math.max(1, width);
    for (const line of this.lines) {
      const g = line.glyphs;
      const s = line.split;
      const start = g[0]!.ink0;
      const end = g[g.length - 1]!.ink1;
      g.forEach((k, i) => {
        let x0 = k.x0;
        let x1 = k.x1;
        if (s !== null) {
          // the letters by the gap move all the way, the last of the line stays where it is
          const move = (x: number) => {
            if (i <= s) return x - line.l.v * Math.pow(Math.max(0, (x - start) / Math.max(1e-4, g[s]!.ink1 - start)), 1.7);
            return x + line.r.v * Math.pow(Math.max(0, (end - x) / Math.max(1e-4, end - g[s + 1]!.ink0)), 1.7);
          };
          x0 = move(x0);
          x1 = move(x1);
        }
        const z = i % 2 ? lift : 0;
        a.set([x0, k.y0, z, x1, k.y0, z, x1, k.y1, z, x0, k.y1, z], (line.first + i) * 12);
      });
    }
    this.pos.needsUpdate = true;
  }

  dispose() {
    this.texture.dispose();
    this.geometry.dispose();
  }
}
