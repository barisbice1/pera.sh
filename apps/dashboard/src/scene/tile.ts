// One tiling texture does all the small-scale work: RG is a ripple slope, B a web of
// light (the edges between Worley cells, which is what sunlight draws on a pool floor)
// and A soft noise. Computed once at start, no image to download.
import * as THREE from "three";

const SIZE = 512;

function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function createTile(): THREE.DataTexture {
  const rand = rng(1204);
  const n = SIZE * SIZE;

  // height: many periodic sines, integer frequencies so it tiles
  const height = new Float32Array(n);
  const comps: Array<[number, number, number, number]> = [];
  for (let i = 0; i < 46; i++) {
    const fr = 2 + Math.floor(rand() * 13);
    const ang = rand() * Math.PI * 2;
    comps.push([Math.round(Math.cos(ang) * fr), Math.round(Math.sin(ang) * fr), 1 / Math.pow(fr, 1.15), rand() * Math.PI * 2]);
  }
  const wave = new Float32Array(SIZE);
  for (const [fx, fy, a, ph] of comps) {
    for (let i = 0; i < SIZE; i++) wave[i] = a * Math.sin((i / SIZE) * Math.PI * 2 + ph);
    for (let y = 0, i = 0; y < SIZE; y++) for (let x = 0; x < SIZE; x++, i++) height[i]! += wave[(fx * x + fy * y) & (SIZE - 1)]!;
  }

  // cells for the light web
  const CELLS = 7;
  const pts: Array<[number, number]> = [];
  for (let i = 0; i < CELLS * CELLS; i++) pts.push([rand(), rand()]);

  const data = new Uint8Array(n * 4);
  const at = (x: number, y: number) => height[((y + SIZE) % SIZE) * SIZE + ((x + SIZE) % SIZE)]!;
  for (let y = 0; y < SIZE; y++)
    for (let x = 0; x < SIZE; x++) {
      const i = y * SIZE + x;
      const gx = (at(x + 1, y) - at(x - 1, y)) * 4.4;
      const gy = (at(x, y + 1) - at(x, y - 1)) * 4.4;
      const u = (x / SIZE) * CELLS;
      const v = (y / SIZE) * CELLS;
      const cu = Math.floor(u);
      const cv = Math.floor(v);
      let f1 = 9;
      let f2 = 9;
      for (let oy = -1; oy <= 1; oy++)
        for (let ox = -1; ox <= 1; ox++) {
          const px = (cu + ox + CELLS) % CELLS;
          const py = (cv + oy + CELLS) % CELLS;
          const [jx, jy] = pts[py * CELLS + px]!;
          const dx = cu + ox + jx - u;
          const dy = cv + oy + jy - v;
          const d = Math.sqrt(dx * dx + dy * dy);
          if (d < f1) {
            f2 = f1;
            f1 = d;
          } else if (d < f2) f2 = d;
        }
      const web = Math.pow(1 - Math.min(1, (f2 - f1) * 1.55), 2.4);
      data[i * 4] = Math.max(0, Math.min(255, 127.5 + gx * 127.5));
      data[i * 4 + 1] = Math.max(0, Math.min(255, 127.5 + gy * 127.5));
      data[i * 4 + 2] = Math.max(0, Math.min(255, web * 255));
      data[i * 4 + 3] = Math.max(0, Math.min(255, 127.5 + height[i]! * 42));
    }

  const tex = new THREE.DataTexture(data, SIZE, SIZE, THREE.RGBAFormat);
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.magFilter = THREE.LinearFilter;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.generateMipmaps = true;
  // the water reads this some twenty times for every point: more than two samples each way cost a tenth of a frame and do not show
  tex.anisotropy = 2;
  tex.needsUpdate = true;
  return tex;
}
