// The relief as a grid of numbers: which terrace a point stands on, how far it is from the
// water, and which way the contour runs there. The city asks it where things can go.
import data from "@/assets/land.json";

/** Height of one sheet of the relief, and of the lowest one above the water. */
export const SHEET = 0.95;
export const SHORE = 0.8;
export const LEVELS = data.layers.length;
export const topOf = (level: number) => (level <= 0 ? 0 : SHORE + (level - 1) * SHEET);

/** The grid: N cells a side, CELL units each, around the middle of the map. */
export const N = 900;
export const CELL = 1 / 3;
export const X0 = 10 - (N * CELL) / 2;
export const Z0 = 35 - (N * CELL) / 2;

export type Ring = number[];

/** Closed rings of the lowest sheet: the coast. Coordinates are tenths of a unit. */
export const coast: Ring[] = data.layers[0]!.map((p) => p[0]!);

export function inside(ring: Ring, x: number, z: number): boolean {
  let c = false;
  const n = ring.length;
  for (let i = 0, j = n - 2; i < n; j = i, i += 2) {
    const xi = ring[i]! / 10;
    const zi = ring[i + 1]! / 10;
    const xj = ring[j]! / 10;
    const zj = ring[j + 1]! / 10;
    if (zi > z !== zj > z && x < ((xj - xi) * (z - zi)) / (zj - zi) + xi) c = !c;
  }
  return c;
}

/** Set every cell inside a shape, row by row. */
export function fill(into: Uint8Array, rings: Ring[], value: number) {
  const xs: number[] = [];
  for (let r = 0; r < N; r++) {
    const z = Z0 + (r + 0.5) * CELL;
    xs.length = 0;
    for (const ring of rings)
      for (let i = 0, j = ring.length - 2; i < ring.length; j = i, i += 2) {
        const za = ring[j + 1]! / 10;
        const zb = ring[i + 1]! / 10;
        if (za > z === zb > z) continue;
        const xa = ring[j]! / 10;
        xs.push(xa + ((ring[i]! / 10 - xa) * (z - za)) / (zb - za));
      }
    xs.sort((a, b) => a - b);
    for (let i = 0; i + 1 < xs.length; i += 2) {
      const a = Math.max(0, Math.ceil((xs[i]! - X0) / CELL - 0.5));
      const b = Math.min(N - 1, Math.floor((xs[i + 1]! - X0) / CELL - 0.5));
      if (b >= a) into.fill(value, r * N + a, r * N + b + 1);
    }
  }
}

export class Ground {
  /** 0 is water, 1 the lowest sheet */
  readonly level = new Uint8Array(N * N);
  /** units to the nearest water */
  readonly shore = new Float32Array(N * N);
  /** a soft version of the relief; its slope gives the streets their direction */
  private soft: Float32Array = this.shore;

  /** Work it out a little at a time, so that a page which is already moving does not notice. */
  *survey(): Generator<void, this> {
    for (let k = 0; k < data.layers.length; k++) {
      for (const poly of data.layers[k]!) fill(this.level, poly, k + 1);
      yield;
    }
    yield* this.distances();
    const h = blur(Float32Array.from(this.level), N, 9);
    yield;
    this.soft = blur(h, N, 9);
    yield;
    return this;
  }

  private *distances(): Generator<void, void> {
    const d = this.shore;
    const D = Math.SQRT2;
    for (let i = 0; i < d.length; i++) d[i] = this.level[i] ? 1e4 : 0;
    for (let r = 1; r < N; r++) {
      for (let c = 1; c < N - 1; c++) {
        const i = r * N + c;
        d[i] = Math.min(d[i]!, d[i - 1]! + 1, d[i - N]! + 1, d[i - N - 1]! + D, d[i - N + 1]! + D);
      }
      if (r % 300 === 0) yield;
    }
    for (let r = N - 2; r >= 0; r--) {
      for (let c = N - 2; c > 0; c--) {
        const i = r * N + c;
        d[i] = Math.min(d[i]!, d[i + 1]! + 1, d[i + N]! + 1, d[i + N + 1]! + D, d[i + N - 1]! + D);
      }
      if (r % 300 === 0) yield;
    }
    for (let i = 0; i < d.length; i++) d[i]! *= CELL;
  }

  index(x: number, z: number): number {
    const c = Math.floor((x - X0) / CELL);
    const r = Math.floor((z - Z0) / CELL);
    return c < 2 || r < 2 || c > N - 3 || r > N - 3 ? -1 : r * N + c;
  }
  levelAt(x: number, z: number): number {
    const i = this.index(x, z);
    return i < 0 ? 0 : this.level[i]!;
  }
  shoreAt(x: number, z: number): number {
    const i = this.index(x, z);
    return i < 0 ? 0 : this.shore[i]!;
  }
  /** Uphill, not normalised. */
  slope(x: number, z: number): [number, number] {
    const i = this.index(x, z);
    if (i < 0) return [0, 0];
    return [this.soft[i + 2]! - this.soft[i - 2]!, this.soft[i + 2 * N]! - this.soft[i - 2 * N]!];
  }

  /** Walk from the water in a direction until there is land; returns the point on the shore. */
  landfall(x: number, z: number, dx: number, dz: number): [number, number] {
    const step = CELL / 2;
    for (let s = 0; s < 80; s += step) if (this.levelAt(x + dx * s, z + dz * s) > 0) return [x + dx * s, z + dz * s];
    return [x + dx * 16, z + dz * 16];
  }
}

/** Box blur, both ways. */
export function blur(src: Float32Array, n: number, r: number): Float32Array {
  const mid = new Float32Array(src.length);
  const out = new Float32Array(src.length);
  const k = 1 / (2 * r + 1);
  const pass = (a: Float32Array, b: Float32Array, step: number, line: number) => {
    for (let l = 0; l < n; l++) {
      const o = l * line;
      let sum = a[o]! * (r + 1);
      for (let i = 0; i < r; i++) sum += a[o + Math.min(i, n - 1) * step]!;
      for (let i = 0; i < n; i++) {
        sum += a[o + Math.min(i + r, n - 1) * step]! - a[o + Math.max(i - r - 1, 0) * step]!;
        b[o + i * step] = sum * k;
      }
    }
  };
  pass(src, mid, 1, n);
  pass(mid, out, n, 1);
  return out;
}
