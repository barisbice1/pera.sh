// A paper boat: one sheet, folded. The same nineteen points are a flat sheet or a boat,
// so a request can sail in, open into the page you sign, and fold itself up again.
import * as THREE from "three";

import { palette } from "./palette";
import { withPasses } from "./passes";

/** Outer rim, starting at the bow and going round. */
const RIM: Array<[number, number, number]> = [
  [0, 0.86, 1.52],
  [0.38, 0.5, 0.7],
  [0.52, 0.42, 0],
  [0.38, 0.5, -0.7],
  [0, 0.86, -1.52],
  [-0.38, 0.5, -0.7],
  [-0.52, 0.42, 0],
  [-0.38, 0.5, 0.7],
];
/** Where hull and sail meet, down in the bilge. */
const KEEL: Array<[number, number, number]> = [
  [0, -0.1, 0.8],
  [0.17, -0.16, 0.42],
  [0.23, -0.17, 0],
  [0.17, -0.16, -0.42],
  [0, -0.1, -0.8],
  [-0.17, -0.16, -0.42],
  [-0.23, -0.17, 0],
  [-0.17, -0.16, 0.42],
];
export const SHEET_W = 1.7;
export const SHEET_H = 2.3;
const FLAT: Array<[number, number]> = [
  [0, 0.5],
  [0.5, 0.5],
  [0.5, 0],
  [0.5, -0.5],
  [0, -0.5],
  [-0.5, -0.5],
  [-0.5, 0],
  [-0.5, 0.5],
];

export interface Slip {
  title: string;
  lines: string[];
}

/** What is printed on the sheet; you see it broken up across the folds. */
function print(slip: Slip): THREE.CanvasTexture {
  const c = document.createElement("canvas");
  c.width = 680;
  c.height = 920;
  const g = c.getContext("2d")!;
  g.fillStyle = "#ffffff";
  g.fillRect(0, 0, c.width, c.height);
  // the amount runs along both long edges, which become the two sides of the hull
  g.fillStyle = "rgba(6,52,60,.86)";
  g.textAlign = "center";
  g.textBaseline = "middle";
  g.font = "800 92px 'Mona Sans Variable', sans-serif";
  for (const side of [1, -1]) {
    g.save();
    g.translate(c.width * (0.5 + side * 0.4), c.height / 2);
    g.rotate((side * Math.PI) / 2);
    g.fillText(slip.title, 0, 0, c.height * 0.7);
    g.restore();
  }
  // the rest is small print in the middle, which becomes the sail
  g.font = "500 21px 'Mona Sans Variable', sans-serif";
  g.fillStyle = "rgba(6,52,60,.3)";
  for (let y = c.height * 0.36, k = 0; k < slip.lines.length; y += 36, k++) g.fillText(slip.lines[k]!, c.width / 2, y, c.width * 0.42);
  // creases, pressed in from both sides
  g.strokeStyle = "rgba(11,95,105,.2)";
  g.lineWidth = 3;
  const cx = c.width / 2;
  const cy = c.height / 2;
  g.beginPath();
  for (const [x, z] of FLAT) {
    g.moveTo(cx, cy);
    g.lineTo(cx + x * c.width, cy - z * c.height);
  }
  g.rect(cx - c.width * 0.25, cy - c.height * 0.25, c.width / 2, c.height / 2);
  g.stroke();
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  t.anisotropy = 4;
  return t;
}

const smooth = (t: number) => t * t * (3 - 2 * t);
const clamp01 = (t: number) => Math.max(0, Math.min(1, t));

export class Boat {
  readonly group = new THREE.Group();
  readonly material: THREE.MeshStandardMaterial;
  private geo = new THREE.BufferGeometry();
  private pos: THREE.BufferAttribute;
  private folded = -1;

  constructor(slip: Slip, scale = 1) {
    const verts = 1 + KEEL.length + RIM.length;
    this.pos = new THREE.BufferAttribute(new Float32Array(verts * 3), 3).setUsage(THREE.DynamicDrawUsage);
    const uv = new Float32Array(verts * 2);
    const put = (i: number, x: number, z: number) => {
      uv[i * 2] = 0.5 + x;
      uv[i * 2 + 1] = 0.5 + z;
    };
    put(0, 0, 0);
    FLAT.forEach(([x, z], i) => put(1 + i, x * 0.5, z * 0.5));
    FLAT.forEach(([x, z], i) => put(9 + i, x, z));
    const idx: number[] = [];
    for (let i = 0; i < 8; i++) {
      const j = (i + 1) % 8;
      idx.push(0, 1 + i, 1 + j);
      idx.push(1 + i, 9 + i, 9 + j, 1 + i, 9 + j, 1 + j);
    }
    this.geo.setAttribute("position", this.pos);
    this.geo.setAttribute("uv", new THREE.BufferAttribute(uv, 2));
    this.geo.setAttribute("normal", new THREE.BufferAttribute(new Float32Array(verts * 3).fill(0.577), 3));
    this.geo.setIndex(idx);
    this.material = withPasses(
      new THREE.MeshStandardMaterial({ color: palette.paper, map: print(slip), roughness: 0.92, metalness: 0, flatShading: true, side: THREE.DoubleSide, envMapIntensity: 0.6, emissive: palette.lamp, emissiveIntensity: 1 }),
      false,
    );
    // three copies colours it is given; these two should follow the hour of the day
    this.material.color = palette.paper;
    this.material.emissive = palette.lamp;
    const mesh = new THREE.Mesh(this.geo, this.material);
    mesh.frustumCulled = false;
    mesh.scale.setScalar(scale);
    mesh.layers.enable(1);
    this.group.add(mesh);
    this.group.layers.enable(1);
    this.fold(1);
  }

  /** Print something else on the same sheet. */
  reprint(slip: Slip) {
    this.material.map?.dispose();
    this.material.map = print(slip);
  }

  /** 1 is a boat, 0 is a flat sheet. */
  fold(f: number) {
    if (Math.abs(f - this.folded) < 1e-4) return;
    this.folded = f;
    const inner = smooth(clamp01((f - 0.0) / 0.72));
    const outer = smooth(clamp01((f - 0.24) / 0.76));
    const peak = smooth(clamp01((f - 0.3) / 0.7));
    const arc = Math.sin(clamp01(f) * Math.PI) * 0.22;
    const p = this.pos;
    p.setXYZ(0, 0, 1.34 * peak + arc * 0.4, 0);
    for (let i = 0; i < 8; i++) {
      const [kx, ky, kz] = KEEL[i]!;
      const [rx, ry, rz] = RIM[i]!;
      const fx = FLAT[i]![0] * SHEET_W;
      const fz = FLAT[i]![1] * SHEET_H;
      p.setXYZ(1 + i, fx * 0.5 + (kx - fx * 0.5) * inner, ky * inner - arc * 0.3, fz * 0.5 + (kz - fz * 0.5) * inner);
      p.setXYZ(9 + i, fx + (rx - fx) * outer, ry * outer + arc * (i % 2 ? 1.4 : 0.7), fz + (rz - fz) * outer);
    }
    p.needsUpdate = true;
    this.geo.computeVertexNormals();
  }

  dispose() {
    this.geo.dispose();
    this.material.map?.dispose();
    this.material.dispose();
  }
}
