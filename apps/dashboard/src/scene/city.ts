// A city on the relief, worked out once from a seed: streets that follow the contours, houses
// along both sides of them, walls along the water, and a few large buildings. No particular
// year, but before bridges. It returns numbers; land.ts turns them into paper.
import { fill, blur, CELL, coast, Ground, inside, N, topOf, X0, Z0 } from "./ground";

export interface Block {
  x: number;
  y: number;
  z: number;
  /** along the street, across it, up */
  w: number;
  d: number;
  h: number;
  turn: number;
  seed: number;
}
export type Kind = "gable" | "hip" | "flat" | "wall" | "tower";

export interface City {
  blocks: Record<Kind, Block[]>;
  basilica: { x: number; y: number; z: number; turn: number };
  churches: Array<{ x: number; y: number; z: number; turn: number; size: number }>;
  /** the round tower on the hill over Pera */
  galata: { x: number; y: number; z: number };
  /** where the chain is held on either shore: the foot of the tower, and which way the water is */
  anchors: Array<{ x: number; z: number; dx: number; dz: number }>;
  /** how much sky the ground sees, one byte a cell, SHADE_N a side */
  shade: Uint8Array;
}
export const SHADE_N = N / 2;

const STREET = 0.25;
const GAP = 3.25; // from one street to the next

const clamp = (v: number, a = 0, b = 1) => Math.max(a, Math.min(b, v));
const ramp = (v: number, a: number, b: number) => clamp((v - a) / (b - a));

// Real places, turned into the map's own units by the same projection as the coast.
const GALATA = { x: -36.5, z: 16.6 };
// Hagia Sophia stands further south; the page's text lies there, so here it moved up toward the point
const BASILICA = { x: 47, z: -21, turn: 0.42 };
const CHURCHES = [
  { x: 27, z: 21, turn: 0.2, size: 1 },
  { x: 7, z: 62, turn: -0.4, size: 1.1 },
  { x: 55.3, z: 66, turn: 0.3, size: 1.15 },
  { x: -9.2, z: 101.9, turn: 0.5, size: 1.1 },
  { x: -13.3, z: 136.3, turn: 0.1, size: 1.6 },
  { x: -29.9, z: 32.5, turn: 0.9, size: 0.85 },
  { x: 90, z: 44, turn: 0.2, size: 1 },
];

/** Built in steps, so that a phone can draw a frame between them. */
export function* buildCity(light: boolean): Generator<void, City> {
  let s = 1453;
  const rand = () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const ground = yield* new Ground().survey();
  yield;

  const blocks: Record<Kind, Block[]> = { gable: [], hip: [], flat: [], wall: [], tower: [] };
  const used = new Uint8Array(N * N);
  const top = new Float32Array(N * N);
  for (let i = 0; i < top.length; i++) top[i] = topOf(ground.level[i]!);
  const old = coast.find((r) => inside(r, 60, 0))!;
  const pera = coast.find((r) => inside(r, GALATA.x, GALATA.z))!;
  const inOld = new Uint8Array(N * N);
  fill(inOld, [old], 1);
  for (let i = 0; i < inOld.length; i++) if (!ground.level[i]) inOld[i] = 0;
  yield;

  /** cells under a turned rectangle; null if one of them is not free */
  const cells: number[] = [];
  const claim = (x: number, z: number, w: number, d: number, turn: number, test: boolean): boolean => {
    cells.length = 0;
    const c = Math.cos(turn);
    const sn = Math.sin(turn);
    for (let a = -w / 2; a <= w / 2 + 1e-6; a += Math.min(CELL * 0.9, w / 2))
      for (let b = -d / 2; b <= d / 2 + 1e-6; b += Math.min(CELL * 0.9, d / 2)) {
        const i = ground.index(x + a * c + b * sn, z - a * sn + b * c);
        if (i < 0 || (test && (used[i] || !ground.level[i]))) return false;
        cells.push(i);
      }
    return true;
  };
  const put = (kind: Kind, x: number, z: number, w: number, d: number, h: number, turn: number, test = true): boolean => {
    if (!claim(x, z, w, d, turn, test)) return false;
    let low = 99;
    let high = 0;
    for (const i of cells) {
      low = Math.min(low, ground.level[i]!);
      high = Math.max(high, ground.level[i]!);
    }
    if (test && high - low > 1) return false;
    const y = topOf(Math.max(1, low));
    const up = h + topOf(Math.max(1, high)) - y;
    for (const i of cells) {
      used[i] = 1;
      top[i] = Math.max(top[i]!, y + up);
    }
    blocks[kind].push({ x, y, z, w, d, h: up, turn, seed: rand() });
    return true;
  };
  const reserve = (x: number, z: number, r: number) => {
    for (let a = -r; a <= r; a += CELL) for (let b = -r; b <= r; b += CELL) if (a * a + b * b <= r * r) {
      const i = ground.index(x + a, z + b);
      if (i >= 0) used[i] = 1;
    }
  };

  // the chain first: it decides where its two towers stand -------------------------------------
  const run = Math.hypot(31, -5.33);
  const ax = 31 / run;
  const az = -5.33 / run;
  const anchors = [-1, 1].map((e) => {
    const [x, z] = ground.landfall(0, 0, ax * e, az * e);
    // the foot of the tower stands on the first sheet, its face to the water
    return { x: x + ax * e * 1.35, z: z + az * e * 1.35, dx: -ax * e, dz: -az * e };
  });
  for (const a of anchors) reserve(a.x, a.z, 2.1);
  reserve(GALATA.x, GALATA.z, 3.1);
  reserve(BASILICA.x, BASILICA.z, 7.6);
  for (const c of CHURCHES) reserve(c.x, c.z, 3.4 * c.size);
  // the long square south of the basilica
  for (let k = 0; k < 12; k++) reserve(79 + k * 0.9, 13 + k * 1.6, 2.2);

  // walls ---------------------------------------------------------------------------------------
  const wallAlong = (path: Array<[number, number]>, every: number) => {
    let since = every * 0.5;
    for (let i = 0; i + 1 < path.length; i++) {
      const [xa, za] = path[i]!;
      const [xb, zb] = path[i + 1]!;
      const len = Math.hypot(xb - xa, zb - za);
      if (len < 0.05 || len > 2.6) continue;
      const turn = Math.atan2(-(zb - za), xb - xa);
      const x = (xa + xb) / 2;
      const z = (za + zb) / 2;
      if (anchors.some((a) => Math.hypot(a.x - x, a.z - z) < 1.3)) continue;
      put("wall", x, z, len + 0.12, 0.42, 1.15, turn, false);
      since += len;
      if (since > every) {
        since = 0;
        put("tower", xb, zb, 1.05, 1.05, 1.95 + rand() * 0.25, turn, false);
      }
    }
  };
  /** The coast, moved inland a little and evened out. */
  const quay = (ring: number[], keep: (x: number, z: number) => boolean): Array<Array<[number, number]>> => {
    const even: Array<[number, number]> = [];
    let left = 0;
    for (let i = 0; i < ring.length; i += 2) {
      const xa = ring[i]! / 10;
      const za = ring[i + 1]! / 10;
      const j = (i + 2) % ring.length;
      const dx = ring[j]! / 10 - xa;
      const dz = ring[j + 1]! / 10 - za;
      const len = Math.hypot(dx, dz);
      for (let t = left; t < len; t += 0.6) even.push([xa + (dx * t) / len, za + (dz * t) / len]);
      left = (left - len) % 0.6;
      if (left < 0) left += 0.6;
    }
    const n = even.length;
    const out: Array<Array<[number, number]>> = [[]];
    for (let i = 0; i < n; i += 2) {
      let x = 0;
      let z = 0;
      for (let k = -5; k <= 5; k++) {
        const p = even[(i + k + n) % n]!;
        x += p[0] / 11;
        z += p[1] / 11;
      }
      // away from the water until there is room for a quay
      for (let k = 0; k < 14 && ground.shoreAt(x, z) < 1.25; k++) {
        const [gx, gz] = ground.slope(x, z);
        const g = Math.hypot(gx, gz) || 1;
        x += (gx / g) * 0.25;
        z += (gz / g) * 0.25;
      }
      if (keep(x, z) && ground.levelAt(x, z) > 0) out.at(-1)!.push([x, z]);
      else if (out.at(-1)!.length) out.push([]);
    }
    return out.filter((p) => p.length > 4);
  };
  for (const p of quay(old, (x, z) => x > -110 && x < 150 && z < 150)) wallAlong(p, 5.4);
  // Galata had walls of its own, with the round tower where they met on the hill
  for (const p of quay(pera, (x, z) => x > -62 && z > -14 && z < 46)) wallAlong(p, 5.4);
  const climb = (xa: number, za: number) => {
    const p: Array<[number, number]> = [];
    const n = Math.ceil(Math.hypot(GALATA.x - xa, GALATA.z - za) / 1.2);
    for (let i = 0; i <= n; i++) {
      const t = i / n;
      p.push([xa + (GALATA.x - xa) * t + Math.sin(t * 5) * 0.7, za + (GALATA.z - za) * t + Math.sin(t * Math.PI) * 1.6]);
    }
    wallAlong(p.slice(1, -1), 6);
  };
  climb(...ground.landfall(-2, -22, -1, 0.34));
  climb(...ground.landfall(-40, 58, -0.24, -1));
  yield;

  // streets and houses ----------------------------------------------------------------------------
  const lanes = new Uint8Array(N * N);
  const density = (x: number, z: number): number => {
    const i = ground.index(x, z);
    if (i < 0 || !ground.level[i]) return 0;
    const sea = ground.shore[i]!;
    if (sea < 2.1) return 0;
    if (inOld[i]) {
      const ridge = ground.level[i]! >= 3 ? 0.12 : 0;
      return clamp(0.98 - ramp(sea, 14, 46) * 0.34 + ridge) * (1 - ramp(z, 110, 180) * 0.75);
    }
    // Pera: a small packed town under its tower, gardens and vineyards behind it
    const dt = Math.hypot(x - GALATA.x, z - GALATA.z);
    if (x > -120 && z > -70) return Math.max(0.96 * (1 - ramp(dt, 26, 40)), 0.42 * (1 - ramp(sea, 3, 11)) * (1 - ramp(dt, 50, 120)), 0.1 * (1 - ramp(dt, 40, 100)));
    return 0.32 * (1 - ramp(sea, 3, 14));
  };
  const cap = light ? 4200 : 7600;
  const total = () => blocks.gable.length + blocks.hip.length + blocks.flat.length;

  const free = (x: number, z: number) => {
    const i = ground.index(x, z);
    return i >= 0 && !lanes[i] && !used[i] && density(x, z) > 0.03;
  };
  const trace = (x0: number, z0: number): Array<[number, number]> => {
    const half = (sign: number) => {
      const pts: Array<[number, number]> = [];
      let x = x0;
      let z = z0;
      let dx = 0;
      let dz = 0;
      for (let k = 0; k < 130; k++) {
        const [gx, gz] = ground.slope(x, z);
        const g = Math.hypot(gx, gz);
        let tx = -gz;
        let tz = gx;
        if (k === 0) {
          const l = g || 1;
          dx = (g ? tx / l : 1) * sign;
          dz = (g ? tz / l : 0) * sign;
        } else if (g > 0.004) {
          tx /= g;
          tz /= g;
          if (tx * dx + tz * dz < 0) {
            tx = -tx;
            tz = -tz;
          }
          if (tx * dx + tz * dz < 0.35) break;
          dx = dx * 0.55 + tx * 0.45;
          dz = dz * 0.55 + tz * 0.45;
          const l = Math.hypot(dx, dz);
          dx /= l;
          dz /= l;
        }
        x += dx * 0.6;
        z += dz * 0.6;
        if (!free(x, z)) break;
        pts.push([x, z]);
      }
      return pts;
    };
    const a = half(-1).reverse();
    return [...a, [x0, z0], ...half(1)];
  };
  const pave = (p: Array<[number, number]>) => {
    const r = GAP * 0.46;
    for (const [x, z] of p)
      for (let a = -r; a <= r; a += CELL)
        for (let b = -r; b <= r; b += CELL)
          if (a * a + b * b < r * r) {
            const i = ground.index(x + a, z + b);
            if (i >= 0) lanes[i] = 1;
          }
  };
  const houses = (p: Array<[number, number]>) => {
    for (const side of [-1, 1]) {
      let at = rand() * 1.2;
      while (at < p.length * 0.6 - 1) {
        const k = Math.min(p.length - 2, Math.floor(at / 0.6));
        const [xa, za] = p[k]!;
        const [xb, zb] = p[k + 1]!;
        const l = Math.hypot(xb - xa, zb - za) || 1;
        const tx = (xb - xa) / l;
        const tz = (zb - za) / l;
        const dens = density(xa, za);
        const near = ground.shoreAt(xa, za) < 7;
        const w = near && rand() < 0.3 ? 2 + rand() * 0.9 : 1 + rand() * 1.05;
        const d = 1.15 + rand() * 0.5;
        // an alley, now and then
        if (rand() < 0.09) at += 0.7;
        if (rand() < dens) {
          const off = STREET + d / 2 + rand() * 0.1;
          const x = xa + tx * (w / 2) - tz * side * off;
          const z = za + tz * (w / 2) + tx * side * off;
          const turn = Math.atan2(-tz, tx) + (rand() - 0.5) * 0.08;
          const h = (0.62 + rand() * 0.62) * (near ? 1.12 : 1) * (rand() < 0.05 ? 1.55 : 1);
          const r = rand();
          put(r < 0.62 ? "gable" : r < 0.86 ? "hip" : "flat", x, z, w * 0.96, d, h, turn);
        }
        at += w + rand() * 0.14;
      }
    }
  };
  const seeds: Array<[number, number]> = [
    [GALATA.x + 8, GALATA.z + 4],
    [34, 8],
    [62, 0],
    [50, 40],
    [0, 84],
    [-20, 6],
    [88, 60],
  ];
  // and a coarse net, so that no hill is forgotten
  for (let z = Z0 + 6; z < Z0 + N * CELL - 6; z += 13) for (let x = X0 + 6; x < X0 + N * CELL - 6; x += 13) seeds.push([x + rand() * 8, z + rand() * 8]);
  let work = 0;
  for (let q = 0; q < seeds.length && total() < cap; q++) {
    const [x, z] = seeds[q]!;
    if (!free(x, z)) continue;
    const p = trace(x, z);
    if (p.length < 7) continue;
    pave(p);
    houses(p);
    for (let i = 3; i + 1 < p.length; i += 9) {
      const dx = p[i + 1]![0] - p[i]![0];
      const dz = p[i + 1]![1] - p[i]![1];
      const l = Math.hypot(dx, dz) || 1;
      for (const e of [-GAP, GAP]) seeds.push([p[i]![0] - (dz / l) * e, p[i]![1] + (dx / l) * e]);
    }
    if (++work % 22 === 0) yield;
  }
  yield;

  // how much sky the ground sees: less beside a wall, at the foot of a terrace, in a narrow street
  const M = SHADE_N;
  const small = new Float32Array(M * M);
  for (let r = 0; r < M; r++) for (let c = 0; c < M; c++) small[r * M + c] = (top[2 * r * N + 2 * c]! + top[2 * r * N + 2 * c + 1]! + top[(2 * r + 1) * N + 2 * c]! + top[(2 * r + 1) * N + 2 * c + 1]!) / 4;
  yield;
  const fine = blur(small, M, 1);
  const wide = blur(blur(small, M, 4), M, 4);
  const shade = new Uint8Array(M * M);
  for (let i = 0; i < shade.length; i++) {
    const r = Math.floor(i / M);
    const base = topOf(ground.level[2 * r * N + 2 * (i % M)]!);
    shade[i] = 255 * (1 - clamp((fine[i]! - base) * 0.5, 0, 0.42)) * (1 - clamp((wide[i]! - base) * 0.34, 0, 0.4));
  }

  const stand = (x: number, z: number) => topOf(ground.levelAt(x, z));
  return {
    blocks,
    basilica: { ...BASILICA, y: stand(BASILICA.x, BASILICA.z) },
    churches: CHURCHES.map((c) => ({ ...c, y: stand(c.x, c.z) })),
    galata: { ...GALATA, y: stand(GALATA.x, GALATA.z) },
    anchors,
    shade,
  };
}
