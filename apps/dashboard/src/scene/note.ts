// What a banknote has that plain paper does not: engraved lines, a border, and the mark of the
// coin it stands for. Everything is drawn here, once for each coin, and shared by all boats.
import * as THREE from "three";

import { stampCoin, type CoinCode } from "@/brand/coins";

/** What a boat is folded from. The hull is the money that leaves; the sail is what comes back. */
export interface Note {
  out: CoinCode;
  back?: CoinCode;
}

/** The ink of each coin, taken from its own mark. */
export const INK: Record<CoinCode, THREE.Color> = { USDC: new THREE.Color("#1f62cf"), XLM: new THREE.Color("#1b262b") };

const TAU = Math.PI * 2;
const canvas = (w: number, h: number) => {
  const c = document.createElement("canvas");
  c.width = w;
  c.height = h;
  return c;
};

/** One closed line of a lathe: a circle that breathes n times on its way round. */
function lathe(g: CanvasRenderingContext2D, x: number, y: number, r: number, a: number, n: number, phase: number, squash = 1) {
  g.beginPath();
  for (let i = 0; i <= 360; i++) {
    const t = (i / 360) * TAU;
    const k = r * (1 + a * Math.cos(n * t + phase));
    g.lineTo(x + Math.cos(t) * k, y + Math.sin(t) * k * squash);
  }
  g.stroke();
}

/** A braid of sine lines between two edges, along x. */
function braid(g: CanvasRenderingContext2D, x0: number, x1: number, y: number, h: number, wave: number, strands: number) {
  for (let s = 0; s < strands; s++) {
    g.beginPath();
    for (let x = x0; x <= x1; x += 2) g.lineTo(x, y + (h / 2) * Math.sin((x / wave) * TAU + (s / strands) * TAU));
    g.stroke();
  }
}

const faces = new Map<CoinCode, HTMLCanvasElement>();

/**
 * The side of the note that is outside when it is a boat, laid out the way the boat is seen:
 * the hull on the upper half, the sail on the lower. White is ink.
 */
export function noteFace(code: CoinCode, w: number, h: number): HTMLCanvasElement {
  const known = faces.get(code);
  if (known) return known;
  const c = canvas(w, h);
  const g = c.getContext("2d")!;
  const half = h / 2;
  const grey = (v: number) => `rgb(${v},${v},${v})`;
  g.fillStyle = grey(240);
  g.fillRect(0, 0, w, h);
  g.lineWidth = 1.6;

  // the hull: engraved lines that swell around the middle, a braid under the rim and one at the water
  g.save();
  g.beginPath();
  g.rect(0, 0, w, half);
  g.clip();
  g.strokeStyle = grey(112);
  for (let k = -9; k <= 9; k++) {
    g.beginPath();
    for (let x = 0; x <= w; x += 8) {
      const d = (x - w / 2) / (w * 0.3);
      g.lineTo(x, half * 0.5 + k * 13.5 * (1 + 0.55 * Math.exp(-d * d)) + 3 * Math.sin(x / 31 + k));
    }
    g.stroke();
  }
  g.fillStyle = grey(74);
  g.fillRect(0, half * 0.055, w, half * 0.125);
  g.strokeStyle = grey(250);
  g.lineWidth = 2.6;
  braid(g, 0, w, half * 0.1175, half * 0.1, 46, 3);
  // a coin at either end, where the ends of the hull turn up
  g.lineWidth = 2;
  for (const x of [w * 0.085, w * 0.915]) {
    g.fillStyle = grey(246);
    g.beginPath();
    g.arc(x, half * 0.44, half * 0.2, 0, TAU);
    g.fill();
    g.fillStyle = grey(14);
    stampCoin(g, code, x, half * 0.44, half * 0.33);
  }
  g.restore();

  // the sail: a rosette, and in it the coin, so large that the folds cut through it
  g.save();
  g.beginPath();
  g.rect(0, half, w, half);
  g.clip();
  g.strokeStyle = grey(104);
  g.lineWidth = 1.5;
  for (let i = 0; i < 9; i++) for (const p of [0, Math.PI]) lathe(g, w / 2, h * 0.86, 54 + i * 34, 0.05, 24, p + i * 0.35, 0.5);
  g.restore();
  faces.set(code, c);
  return c;
}

const backs = new Map<CoinCode, THREE.CanvasTexture>();

/** The other side, the one with room to write on: a border, and the coin as a watermark. */
export function noteBack(code: CoinCode): THREE.Texture {
  const known = backs.get(code);
  if (known) return known;
  const w = 768;
  const h = 1039;
  const c = canvas(w, h);
  const g = c.getContext("2d")!;
  const grey = (v: number) => `rgb(${v},${v},${v})`;
  g.fillStyle = grey(25);
  g.fillRect(0, 0, w, h);
  // fine lines that lean on each other, too light to get in the way of the writing
  g.lineWidth = 1.2;
  g.strokeStyle = grey(42);
  for (let y = -40; y < h + 40; y += 13) {
    g.beginPath();
    for (let x = 0; x <= w; x += 8) g.lineTo(x, y + 9 * Math.sin(x / 74 + y / 90) + 5 * Math.sin(x / 29 - y / 60));
    g.stroke();
  }
  g.strokeStyle = grey(54);
  for (let i = 0; i < 7; i++) for (const p of [0, Math.PI]) lathe(g, w / 2, h / 2, 236 + i * 13, 0.045, 28, p + i * 0.3);
  g.fillStyle = grey(50);
  stampCoin(g, code, w / 2, h / 2, 420);
  // the border, a braid on solid ink with a hairline inside it
  const m = 13;
  const b = 22;
  g.lineWidth = b;
  g.strokeStyle = grey(214);
  g.strokeRect(m + b / 2, m + b / 2, w - 2 * m - b, h - 2 * m - b);
  g.lineWidth = 1.6;
  g.strokeStyle = grey(170);
  g.strokeRect(m + b + 5, m + b + 5, w - 2 * (m + b + 5), h - 2 * (m + b + 5));
  g.lineWidth = 2.2;
  g.strokeStyle = grey(30);
  for (const y of [m + b / 2, h - m - b / 2]) braid(g, m + b, w - m - b, y, b * 0.62, 34, 3);
  g.save();
  g.rotate(Math.PI / 2);
  for (const x of [m + b / 2, w - m - b / 2]) braid(g, m + b, h - m - b, -x, b * 0.62, 34, 3);
  g.restore();
  const t = new THREE.CanvasTexture(c);
  t.anisotropy = 8;
  backs.set(code, t);
  return t;
}
