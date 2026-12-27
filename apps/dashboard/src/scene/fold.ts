// The shape of a folded paper boat, and of the sheet it was folded from. One grid of points
// covers both: q runs from the middle of the sheet (the top of the sail) to its edge (the
// keel), u runs along each side from the bow (1) to the stern (-1).
//
//   q 0 … TROUGH      the sail: two faces that meet in a fold fore and aft
//   q TROUGH … LIP    the inner wall, rising from the foot of the sail
//   q LIP … 1         over the gunwale and down the outside: the second layer of the hull
export const SHEET_W = 1.7;
export const SHEET_H = 2.3;
export const TROUGH = 0.4;
export const LIP = 0.665;

export const PEAK = 1.36;
export const KEEL_Y = -0.17;
export const TIP_Z = 1.52;
const FOLD = 0.013; // half the thickness of a folded edge

type P3 = [number, number, number];
const mix = (a: number, b: number, t: number) => a + (b - a) * t;
const pw = (v: number, e: number) => Math.pow(Math.abs(v), e);

/** Hand-folded: no two corners land quite where they should. */
const OFF = { peakX: 0.018, peakZ: -0.035, beam: [0.57, 0.545], tip: [0.79, 0.752] } as const;

function gunwale(u: number, side: number): P3 {
  const b = OFF.beam[side > 0 ? 0 : 1];
  const tip = OFF.tip[u > 0 ? 0 : 1];
  return [side * b * (1 - pw(u, 1.75)), mix(0.505, tip, pw(u, 2.1)) + side * 0.008 * (1 - u * u), TIP_Z * u];
}
function trough(u: number, side: number): P3 {
  return [side * 0.185 * (1 - pw(u, 1.7)), mix(0.07, 0.4, pw(u, 1.35)), 0.9 * u];
}
function keel(u: number, side: number): P3 {
  return [side * 0.27 * (1 - pw(u, 1.9)), KEEL_Y, 0.79 * u];
}
const lerp3 = (a: P3, b: P3, t: number): P3 => [mix(a[0], b[0], t), mix(a[1], b[1], t), mix(a[2], b[2], t)];

/** Where a point of the sheet ends up in the boat. */
export function boatPoint(q: number, u: number, side: number): P3 {
  const g = gunwale(u, side);
  const flatEnds = 1 - pw(u, 6);
  if (q <= TROUGH) {
    const r = q / TROUGH;
    const p = lerp3([OFF.peakX, PEAK, OFF.peakZ], trough(u, side), r);
    // the faces of the sail belly out a little, one more than the other
    p[0] += side * (side > 0 ? 0.034 : 0.022) * Math.sin(Math.PI * r) * (1 - u * u);
    return p;
  }
  if (q <= LIP) {
    const r = (q - TROUGH) / (LIP - TROUGH);
    const top: P3 = [g[0] - side * FOLD * flatEnds, g[1] - FOLD, g[2] * (1 - 0.006)];
    const p = lerp3(trough(u, side), top, r);
    p[0] += side * 0.03 * Math.sin(Math.PI * r) * (1 - u * u);
    return p;
  }
  // over the edge: a small half circle, then down
  const bend = 0.02;
  if (q <= LIP + bend) {
    const a = ((q - LIP) / bend) * Math.PI;
    return [g[0] - side * FOLD * Math.cos(a) * flatEnds, g[1] - FOLD + Math.sin(a) * FOLD, g[2] * (1 - 0.006 * Math.cos(a))];
  }
  const r = (q - LIP - bend) / (1 - LIP - bend);
  const p = lerp3([g[0] + side * FOLD * flatEnds, g[1] - FOLD, g[2] * 1.006], keel(u, side), r);
  p[0] += side * (0.034 + 0.012 * Math.sin(u * 5 + side)) * Math.sin(Math.PI * r) * (1 - u * u);
  return p;
}

/** Where the same point lies on the open sheet, -0.5 … 0.5 each way. */
export function sheetPoint(q: number, u: number, side: number): [number, number] {
  const CORNER = 0.8;
  const k = Math.abs(u) > CORNER ? (1 - Math.abs(u)) / (1 - CORNER) : 1;
  const z = Math.abs(u) > CORNER ? Math.sign(u) : u / CORNER;
  return [side * 0.5 * k * q, 0.5 * z * q];
}

/** How much open sky a point of the finished boat sees; 1 is all of it. */
function openness(q: number, u: number, side: number): number {
  const g = gunwale(u, side);
  const p = boatPoint(q, u, side);
  if (q > LIP) {
    // the outside: a little darker under the flare
    return mix(1, 0.72, Math.min(1, Math.max(0, (g[1] - p[1]) / 0.7)) * (1 - 0.4 * u * u));
  }
  const rimY = g[1];
  const d = Math.max(0, rimY - p[1]);
  // the gap between sail and wall, at the height of the rim
  const s = lerp3([0, PEAK, 0], trough(u, side), (PEAK - rimY) / Math.max(0.2, PEAK - trough(u, side)[1]));
  const w = Math.max(0.05, Math.abs(g[0]) - Math.abs(s[0])) + 0.16 * u * u;
  const inside = w / Math.sqrt(w * w + 1.7 * d * d);
  return q <= TROUGH ? mix(1, 0.94, q / TROUGH) * inside : inside * mix(0.9, 1, (q - TROUGH) / (LIP - TROUGH));
}

export interface Folded {
  /** points per ring and number of rings */
  cols: number;
  rows: number;
  boat: Float32Array;
  /** x, z on the sheet and q */
  flat: Float32Array;
  ao: Float32Array;
  index: Uint16Array;
}

const U = [1, 0.985, 0.93, 0.8, 0.62, 0.42, 0.21, 0, -0.21, -0.42, -0.62, -0.8, -0.93, -0.985];
const Q = [0, 0.012, 0.07, 0.15, 0.24, 0.33, 0.39, TROUGH, 0.41, 0.47, 0.56, 0.64, LIP, LIP + 0.005, LIP + 0.01, LIP + 0.015, LIP + 0.02, 0.7, 0.76, 0.84, 0.92, 1];

let made: Folded | null = null;

/** The grid, worked out once and shared by every boat. */
export function folded(): Folded {
  if (made) return made;
  // starboard from the bow to the stern, then port back again
  const ring: Array<[number, number]> = [...U.map((u): [number, number] => [u, 1]), ...U.map((u): [number, number] => [-u, -1])];
  const cols = ring.length;
  const rows = Q.length;
  const boat = new Float32Array(cols * rows * 3);
  const flat = new Float32Array(cols * rows * 3);
  const ao = new Float32Array(cols * rows);
  const index: number[] = [];
  Q.forEach((q, r) =>
    ring.forEach(([u, side], c) => {
      const i = r * cols + c;
      boat.set(boatPoint(q, u, side), i * 3);
      const [x, z] = sheetPoint(q, u, side);
      flat.set([x, z, q], i * 3);
      ao[i] = openness(q, u, side);
      if (r === rows - 1) return;
      const j = r * cols + ((c + 1) % cols);
      // seen from above on the open sheet this winding faces up
      if (r > 0) index.push(i, i + cols, j);
      index.push(j, i + cols, j + cols);
    }),
  );
  made = { cols, rows, boat, flat, ao, index: new Uint16Array(index) };
  return made;
}
