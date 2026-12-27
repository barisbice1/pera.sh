// Istanbul in cut paper: the real coast and the real hills around the Golden Horn, stacked
// sheet on sheet, with a paper city standing on them and the chain hanging where the historic
// one did, from the shore of Pera to the sea wall of the old city.
// Coastline: OpenStreetMap contributors (ODbL). Heights: Terrain Tiles on AWS (EU-DEM, SRTM).
import * as THREE from "three";
import { mergeGeometries } from "three/addons/utils/BufferGeometryUtils.js";

import data from "@/assets/land.json";

import { linkGeometry } from "./chain";
import { buildCity, SHADE_N, type Block, type City, type Kind } from "./city";
import { CELL, LEVELS, N, SHEET, SHORE, X0, Z0 } from "./ground";
import { palette } from "./palette";

const ramp = (a: string, b: string, n: number) => Array.from({ length: n }, (_, i) => new THREE.Color(a).lerp(new THREE.Color(b), i / (n - 1)));
const DAY = ramp("#a9bbba", "#d6ded9", LEVELS);
const NIGHT = ramp("#164a53", "#2f7d87", LEVELS);
const BUILT = { day: new THREE.Color("#f3f1ea"), night: new THREE.Color("#4b98a0") };

const BEVEL = 0.15;

/** A part of a building: flat faces, and how much light reaches each corner. */
class Folded {
  private p: number[] = [];
  private n: number[] = [];
  private s: number[] = [];
  private a = new THREE.Vector3();
  private b = new THREE.Vector3();
  private c = new THREE.Vector3();

  face(pts: number[][], shade: (y: number) => number) {
    const [o, u, v] = [pts[0]!, pts[1]!, pts[2]!];
    this.a.set(u[0]! - o[0]!, u[1]! - o[1]!, u[2]! - o[2]!);
    this.b.set(v[0]! - o[0]!, v[1]! - o[1]!, v[2]! - o[2]!);
    this.c.crossVectors(this.a, this.b).normalize();
    for (let i = 1; i + 1 < pts.length; i++)
      for (const q of [pts[0]!, pts[i]!, pts[i + 1]!]) {
        this.p.push(q[0]!, q[1]!, q[2]!);
        this.n.push(this.c.x, this.c.y, this.c.z);
        this.s.push(shade(q[1]!));
      }
  }
  /** Four walls between two rectangles, w and d wide at the bottom and at the top. */
  walls(y0: number, y1: number, w0: number, d0: number, w1 = w0, d1 = d0, shade: (y: number) => number = foot) {
    const lo = [[-w0, -d0], [w0, -d0], [w0, d0], [-w0, d0]].map(([x, z]) => [x! / 2, y0, z! / 2]);
    const hi = [[-w1, -d1], [w1, -d1], [w1, d1], [-w1, d1]].map(([x, z]) => [x! / 2, y1, z! / 2]);
    for (let i = 0; i < 4; i++) {
      const j = (i + 1) % 4;
      this.face([lo[j]!, lo[i]!, hi[i]!, hi[j]!], shade);
    }
  }
  cap(y: number, w: number, d: number, shade = 1) {
    this.face([[-w / 2, y, d / 2], [w / 2, y, d / 2], [w / 2, y, -d / 2], [-w / 2, y, -d / 2]], () => shade);
  }
  done() {
    const g = new THREE.BufferGeometry();
    g.setAttribute("position", new THREE.Float32BufferAttribute(this.p, 3));
    g.setAttribute("normal", new THREE.Float32BufferAttribute(this.n, 3));
    g.setAttribute("aShade", new THREE.Float32BufferAttribute(this.s, 1));
    return g;
  }
}
/** Walls are darkest where they meet the ground. */
const foot = (y: number) => 0.58 + 0.42 * Math.min(1, Math.max(0, y) / 0.7);
const eave = (y: number) => (y > 0.5 ? 0.86 : 0.58);

/** One house of each kind, a unit in every direction; the city stretches them. */
function kinds(): Record<Kind, THREE.BufferGeometry> {
  const gable = new Folded();
  const e = 0.6;
  gable.walls(0, e, 0.94, 0.94, 0.94, 0.94, eave);
  gable.face([[0.47, e, 0.47], [0.47, e, -0.47], [0.47, 0.97, 0]], () => 0.9);
  gable.face([[-0.47, e, -0.47], [-0.47, e, 0.47], [-0.47, 0.97, 0]], () => 0.9);
  gable.face([[-0.5, e - 0.03, 0.52], [0.5, e - 0.03, 0.52], [0.5, 1, 0], [-0.5, 1, 0]], () => 1);
  gable.face([[0.5, e - 0.03, -0.52], [-0.5, e - 0.03, -0.52], [-0.5, 1, 0], [0.5, 1, 0]], () => 1);

  const hip = new Folded();
  hip.walls(0, 0.64, 0.94, 0.94, 0.94, 0.94, eave);
  const r = 0.2;
  hip.face([[-0.51, 0.62, 0.51], [0.51, 0.62, 0.51], [r, 1, 0], [-r, 1, 0]], () => 1);
  hip.face([[0.51, 0.62, -0.51], [-0.51, 0.62, -0.51], [-r, 1, 0], [r, 1, 0]], () => 1);
  hip.face([[0.51, 0.62, 0.51], [0.51, 0.62, -0.51], [r, 1, 0]], () => 1);
  hip.face([[-0.51, 0.62, -0.51], [-0.51, 0.62, 0.51], [-r, 1, 0]], () => 1);

  const flat = new Folded();
  flat.walls(0, 1, 1, 1);
  flat.cap(0.93, 1, 1, 0.94);
  const wall = new Folded();
  wall.walls(0, 1, 1, 1.15, 1, 0.9);
  wall.cap(1, 1, 0.9);
  const tower = new Folded();
  tower.walls(0, 0.8, 1.04, 1.04, 0.96, 0.96);
  tower.walls(0.8, 0.84, 0.96, 0.96, 1.14, 1.14, () => 0.66);
  tower.walls(0.84, 1, 1.14, 1.14, 1.14, 1.14, () => 0.95);
  tower.cap(1, 1.14, 1.14);
  return { gable: gable.done(), hip: hip.done(), flat: flat.done(), wall: wall.done(), tower: tower.done() };
}

/** Give a ready-made shape the attribute the rest has, and put it somewhere. */
function part(g: THREE.BufferGeometry, x: number, y: number, z: number, shade: (y: number, ny: number) => number = () => 1, turn = 0): THREE.BufferGeometry {
  const o = g.index ? g.toNonIndexed() : g;
  const p = o.attributes.position!;
  const n = o.attributes.normal!;
  const s = new Float32Array(p.count);
  for (let i = 0; i < p.count; i++) s[i] = shade(p.getY(i), n.getY(i));
  o.setAttribute("aShade", new THREE.BufferAttribute(s, 1));
  o.deleteAttribute("uv");
  if (turn) o.rotateY(turn);
  o.translate(x, y, z);
  return o;
}

function dome(r: number, squash = 1): THREE.BufferGeometry {
  const g = new THREE.SphereGeometry(r, 24, 9, 0, Math.PI * 2, 0, Math.PI / 2);
  g.scale(1, squash, 1);
  return g;
}

/** A great church: a dome on a square, two half domes leaning on it, buttresses holding it all up. */
function basilica(): THREE.BufferGeometry {
  const f = new Folded();
  const at = (w: number, d: number, y0: number, y1: number, x: number, z: number) => {
    const o = new Folded();
    o.walls(y0, y1, w, d, w, d, (y) => 0.6 + 0.4 * Math.min(1, y / 2.4));
    o.cap(y1, w, d, 0.97);
    return o.done().translate(x, 0, z);
  };
  f.cap(0, 0.01, 0.01);
  const parts = [f.done(), at(12, 8.6, 0, 1.6, 0, 0), at(9.4, 5.2, 1.6, 2.5, 0, 0), at(4.9, 5.4, 1.6, 3.9, 0, 0), at(1.5, 9.6, 0, 0.95, -6.6, 0)];
  // half domes east and west, lower than the great one
  for (const e of [-1, 1]) {
    parts.push(part(dome(2.25, 0.86), e * 2.4, 2.45, 0, (y) => 0.72 + 0.14 * y));
    parts.push(part(dome(1.1, 0.8), e * 4.3, 2.0, 0, (y) => 0.72 + 0.25 * y));
    for (const z of [-1, 1]) {
      parts.push(at(1.1, 1.5, 0, 3.5, e * 1.95, z * 3.35));
      parts.push(part(dome(0.72, 0.8), e * 4.4, 1.6, z * 3, (y) => 0.7 + 0.4 * y));
    }
  }
  parts.push(part(new THREE.CylinderGeometry(2.32, 2.38, 0.62, 28, 1, true), 0, 4.2, 0, () => 0.86));
  parts.push(part(dome(2.36, 0.74), 0, 4.5, 0, (y) => 0.84 + 0.1 * y));
  return mergeGeometries(parts);
}

function church(size: number): THREE.BufferGeometry {
  const f = new Folded();
  f.walls(0, 1.35, 4.4, 3.6);
  f.cap(1.35, 4.4, 3.6, 0.96);
  f.walls(1.35, 1.95, 4.2, 1.5);
  f.cap(1.95, 4.2, 1.5);
  f.walls(1.35, 1.95, 1.5, 3.5);
  f.cap(1.951, 1.5, 3.5);
  const parts = [f.done(), part(new THREE.CylinderGeometry(0.82, 0.86, 0.7, 16, 1, true), 0, 2.25, 0, () => 0.86), part(dome(0.86, 0.85), 0, 2.58, 0, (y) => 0.86 + 0.16 * y)];
  for (const x of [-1, 1]) for (const z of [-1, 1]) parts.push(part(dome(0.46, 0.85), x * 1.5, 1.34, z * 1.2, (y) => 0.76 + 0.5 * y));
  return mergeGeometries(parts).scale(size, size, size);
}

/** Galata Tower: a tapering round shaft, a gallery that steps out near the top, a cone over it. */
function galata(): THREE.BufferGeometry {
  const v = (r: number, y: number) => new THREE.Vector2(r, y);
  const lathe = (pts: THREE.Vector2[]) => {
    const g = new THREE.LatheGeometry(pts, 28).toNonIndexed();
    g.computeVertexNormals();
    return g;
  };
  const soft = (pts: THREE.Vector2[]) => new THREE.LatheGeometry(pts, 28);
  const parts = [
    part(soft([v(2.15, -0.4), v(2.1, 0.32)]), 0, 0, 0, () => 0.62),
    part(lathe([v(2.1, 0.32), v(1.66, 0.4)]), 0, 0, 0, () => 0.7),
    part(soft([v(1.66, 0.4), v(1.38, 6.1)]), 0, 0, 0, (y) => 0.6 + 0.4 * Math.min(1, y / 2.6) - 0.22 * Math.max(0, (y - 5.4) / 0.7)),
    part(lathe([v(1.38, 6.1), v(1.78, 6.42)]), 0, 0, 0, () => 0.62),
    part(soft([v(1.78, 6.42), v(1.78, 6.86)]), 0, 0, 0, () => 0.98),
    part(lathe([v(1.78, 6.86), v(1.3, 6.88)]), 0, 0, 0, () => 0.8),
    part(soft([v(1.3, 6.88), v(1.3, 7.9)]), 0, 0, 0, (y) => 0.68 + 0.2 * (y - 6.88)),
    part(lathe([v(1.3, 7.9), v(1.62, 7.86)]), 0, 0, 0, () => 0.6),
    part(soft([v(1.62, 7.86), v(0.05, 11.1)]), 0, 0, 0, () => 1),
    part(new THREE.CylinderGeometry(0.05, 0.08, 0.9, 6), 0, 11.4, 0),
  ];
  // openings under the roof, all the way round
  for (let i = 0; i < 12; i++) {
    const a = ((i + 0.5) / 12) * Math.PI * 2;
    const f = new Folded();
    f.walls(7.05, 7.72, 0.3, 0.06, 0.3, 0.06, () => 0.34);
    parts.push(f.done().rotateY(a).translate(Math.sin(a) * 1.3, 0, Math.cos(a) * 1.3));
  }
  return mergeGeometries(parts);
}

/** The small tower that holds one end of the chain. */
function keep(): THREE.BufferGeometry {
  const f = new Folded();
  f.walls(-0.5, 0.4, 2.9, 2.9, 2.6, 2.6, () => 0.62);
  f.walls(0.4, 3.2, 2.3, 2.3, 2.1, 2.1, (y) => 0.62 + 0.38 * Math.min(1, y / 2));
  f.cap(0.4, 2.6, 2.6, 0.75);
  f.walls(3.2, 3.42, 2.1, 2.1, 2.5, 2.5, () => 0.62);
  f.walls(3.42, 3.75, 2.5, 2.5, 2.5, 2.5, () => 0.96);
  f.cap(3.75, 2.5, 2.5, 0.9);
  const parts = [f.done()];
  for (let i = 0; i < 12; i++) {
    const s = Math.floor(i / 3);
    const t = ((i % 3) - 1) * 0.92;
    const m = new Folded();
    m.walls(3.75, 4.15, 0.46, 0.3);
    m.cap(4.15, 0.46, 0.3);
    parts.push(m.done().rotateY((s * Math.PI) / 2).translate(s === 0 ? t : s === 1 ? 1.1 : s === 2 ? -t : -1.1, 0, s === 0 ? 1.1 : s === 1 ? -t : s === 2 ? -1.1 : t));
  }
  return mergeGeometries(parts);
}

export class Land {
  readonly group = new THREE.Group();
  /** true once everything stands */
  ready = false;
  private sheets: THREE.MeshStandardMaterial[] = [];
  private night = { value: 0 };
  private shade: THREE.DataTexture;
  private built: THREE.MeshStandardMaterial;
  private cast = new THREE.ShadowMaterial({ color: "#0d5a66", transparent: true, depthWrite: false, opacity: 0 });
  private chain = new THREE.Group();

  constructor(
    private iron: THREE.Material,
    private light = false,
  ) {
    this.shade = new THREE.DataTexture(new Uint8Array(SHADE_N * SHADE_N).fill(255), SHADE_N, SHADE_N, THREE.RedFormat);
    this.shade.magFilter = this.shade.minFilter = THREE.LinearFilter;
    this.shade.needsUpdate = true;
    this.built = this.masonry();
    this.group.visible = false;
  }

  /** Puts the map together a piece at a time; call next() whenever there is a moment. */
  *build(): Generator<void, void> {
    for (let k = 0; k < LEVELS; k++) {
      this.group.add(this.sheet(k));
      if (k % 2) yield;
    }
    const make = buildCity(this.light);
    let step = make.next();
    while (!step.done) {
      yield;
      step = make.next();
    }
    const city = step.value;
    (this.shade.image.data as Uint8Array).set(city.shade);
    this.shade.needsUpdate = true;
    const shape = kinds();
    for (const k of Object.keys(shape) as Kind[]) this.group.add(this.many(shape[k], city.blocks[k]));
    yield;
    this.landmarks(city);
    this.hang(city);
    const water = new THREE.Mesh(new THREE.PlaneGeometry(N * CELL, N * CELL).rotateX(-Math.PI / 2), this.cast);
    water.position.set(X0 + (N * CELL) / 2, 0.06, Z0 + (N * CELL) / 2);
    water.receiveShadow = true;
    water.renderOrder = 2;
    this.group.add(water);
    this.ready = true;
  }

  private sheet(k: number) {
    const shapes = data.layers[k]!.map((poly) => {
      const ring = (r: number[]) => {
        const pts: THREE.Vector2[] = [];
        // the shape is drawn in x/y and then laid down, so z flips sign
        for (let i = 0; i < r.length; i += 2) pts.push(new THREE.Vector2(r[i]! / 10, -r[i + 1]! / 10));
        return pts;
      };
      const s = new THREE.Shape(ring(poly[0]!));
      for (const h of poly.slice(1)) s.holes.push(new THREE.Path(ring(h)));
      return s;
    });
    const bottom = k === 0 ? -1.2 : SHORE + (k - 1) * SHEET;
    const h = SHORE + k * SHEET - bottom;
    const geo = new THREE.ExtrudeGeometry(shapes, { depth: h - BEVEL * 2, bevelEnabled: true, bevelThickness: BEVEL, bevelSize: BEVEL, bevelOffset: -BEVEL, bevelSegments: 2, curveSegments: 1 });
    geo.rotateX(-Math.PI / 2);
    const mat = new THREE.MeshStandardMaterial({ color: DAY[k]!, roughness: 0.95, metalness: 0, envMapIntensity: 0.28 });
    mat.onBeforeCompile = (s) => {
      s.uniforms.uShade = { value: this.shade };
      s.vertexShader = s.vertexShader.replace("#include <common>", "#include <common>\nvarying vec3 vG;").replace("#include <begin_vertex>", "#include <begin_vertex>\nvG = (modelMatrix * vec4(position, 1.0)).xyz;");
      s.fragmentShader = s.fragmentShader
        .replace("#include <common>", "#include <common>\nvarying vec3 vG;\nuniform sampler2D uShade;")
        .replace("#include <map_fragment>", `vec2 gu = (vG.xz - vec2(${X0.toFixed(2)}, ${Z0.toFixed(2)})) / ${(N * CELL).toFixed(2)};\n  float sky = texture2D(uShade, clamp(gu, 0.0, 1.0)).r;\n  diffuseColor.rgb *= mix(0.16, 1.0, sky);`);
    };
    mat.customProgramCacheKey = () => "sheet";
    const mesh = new THREE.Mesh(geo, mat);
    mesh.position.y = bottom + BEVEL;
    mesh.castShadow = mesh.receiveShadow = true;
    this.sheets.push(mat);
    return mesh;
  }

  /** What the buildings are made of: the same paper, with a few lamps behind it at night. */
  private masonry() {
    const m = new THREE.MeshStandardMaterial({ color: BUILT.day.clone(), roughness: 0.93, metalness: 0, envMapIntensity: 0.4 });
    m.onBeforeCompile = (s) => {
      s.uniforms.uNight = this.night;
      s.vertexShader = s.vertexShader
        .replace("#include <common>", "#include <common>\nattribute float aShade;\nvarying float vShade;\nvarying vec4 vCell;")
        .replace(
          "#include <begin_vertex>",
          `#include <begin_vertex>
vShade = aShade;
vCell = vec4(position, 0.0);
#ifdef USE_INSTANCING
  vCell.w = fract(sin(dot(instanceMatrix[3].xz, vec2(12.9898, 78.233))) * 43758.5453);
#endif`,
        );
      s.fragmentShader = s.fragmentShader
        .replace("#include <common>", "#include <common>\nvarying float vShade;\nvarying vec4 vCell;\nuniform float uNight;")
        .replace("#include <map_fragment>", "diffuseColor.rgb *= vShade * (0.93 + 0.07 * vCell.w);")
        .replace(
          "#include <emissivemap_fragment>",
          /* glsl */ `
  if (uNight > 0.01 && vCell.w > 0.42) {
    // one lit window on one wall, not the same one everywhere
    float hw = fract(vCell.w * 57.0) - 0.5;
    float win = smoothstep(0.24, 0.1, abs(vCell.x - hw * 0.5)) * smoothstep(0.2, 0.08, abs(vCell.y - 0.34)) * step(0.4, vCell.z);
    totalEmissiveRadiance += vec3(1.0, 0.7, 0.36) * win * uNight * 1.5;
  }`,
        );
    };
    m.customProgramCacheKey = () => "masonry";
    return m;
  }

  private many(geo: THREE.BufferGeometry, blocks: Block[]) {
    const mesh = new THREE.InstancedMesh(geo, this.built, blocks.length);
    const m = new THREE.Matrix4();
    const q = new THREE.Quaternion();
    const up = new THREE.Vector3(0, 1, 0);
    const at = new THREE.Vector3();
    const size = new THREE.Vector3();
    blocks.forEach((b, i) => mesh.setMatrixAt(i, m.compose(at.set(b.x, b.y - 0.1, b.z), q.setFromAxisAngle(up, b.turn), size.set(b.w, b.h + 0.1, b.d))));
    mesh.castShadow = mesh.receiveShadow = true;
    mesh.frustumCulled = false;
    return mesh;
  }

  private landmarks(city: City) {
    const put = (g: THREE.BufferGeometry, x: number, y: number, z: number, turn = 0) => g.rotateY(turn).translate(x, y - 0.05, z);
    const b = city.basilica;
    const all = [put(basilica(), b.x, b.y, b.z, b.turn), put(galata(), city.galata.x, city.galata.y, city.galata.z)];
    for (const c of city.churches) all.push(put(church(c.size), c.x, c.y, c.z, c.turn));
    for (const a of city.anchors) all.push(put(keep(), a.x, SHORE, a.z, Math.atan2(a.dx, a.dz)));
    // a column on the square beside the great church
    all.push(put(part(new THREE.CylinderGeometry(0.26, 0.3, 4.4, 10), 0, 2.2, 0, (y) => 0.8 + 0.09 * y), b.x + 8.2, b.y, b.z + 6.4));
    const mesh = new THREE.Mesh(mergeGeometries(all), this.built);
    mesh.castShadow = mesh.receiveShadow = true;
    this.group.add(mesh);
  }

  /** The chain, from one tower to the other: high at the ends, down on its floats in the middle. */
  private hang(city: City) {
    const FACE = 1.12;
    const [a, b] = city.anchors.map((t) => new THREE.Vector3(t.x + t.dx * FACE, SHORE + 2.15, t.z + t.dz * FACE)) as [THREE.Vector3, THREE.Vector3];
    const flat = Math.hypot(b.x - a.x, b.z - a.z);
    const REST = 0.3;
    // a catenary through both ends that just reaches the water: solve for its one parameter
    const drop = a.y - REST;
    let lo = 1;
    let hi = 4000;
    for (let i = 0; i < 60; i++) {
      const c = (lo + hi) / 2;
      if (c * (Math.cosh(flat / 2 / c) - 1) > drop) lo = c;
      else hi = c;
    }
    const c = (lo + hi) / 2;
    const at = (t: number, o = new THREE.Vector3()) => {
      const x = (t - 0.5) * flat;
      // the current pushes the middle a little toward the inner harbour
      const bow = 1.1 * (1 - Math.pow(2 * t - 1, 2));
      return o.set(a.x + (b.x - a.x) * t + ((b.z - a.z) / flat) * -bow, REST + c * (Math.cosh(x / c) - 1), a.z + (b.z - a.z) * t + ((b.x - a.x) / flat) * bow);
    };
    // points an equal length of chain apart, the last one exactly on the far tower
    const FINE = 800;
    const len = [0];
    const p = at(0);
    const q = new THREE.Vector3();
    for (let i = 1; i <= FINE; i++) {
      at(i / FINE, q);
      len.push(len[i - 1]! + q.distanceTo(p));
      p.copy(q);
    }
    const SIZE = 1.75;
    const { geo, pitch } = linkGeometry(40, 9);
    const links = Math.round(len[FINE]! / (pitch * SIZE));
    const scale = len[FINE]! / links / pitch;
    const pts: THREE.Vector3[] = [];
    let k = 0;
    for (let i = 0; i <= links; i++) {
      const want = (len[FINE]! * i) / links;
      while (k < FINE - 1 && len[k + 1]! < want) k++;
      at((k + (want - len[k]!) / Math.max(1e-6, len[k + 1]! - len[k]!)) / FINE, q);
      pts.push(q.clone());
    }
    geo.setAttribute("aSeed", new THREE.InstancedBufferAttribute(Float32Array.from({ length: links }, (_, i) => (i * 0.61803) % 1), 1));
    const mesh = new THREE.InstancedMesh(geo, this.iron, links);
    const X = new THREE.Vector3(1, 0, 0);
    const m = new THREE.Matrix4();
    const turn = new THREE.Quaternion();
    const roll = new THREE.Quaternion();
    for (let i = 0; i < links; i++) {
      const dir = q.subVectors(pts[i + 1]!, pts[i]!).normalize();
      turn.setFromUnitVectors(X, dir).multiply(roll.setFromAxisAngle(X, 0.25 + (i % 2) * (Math.PI / 2)));
      m.compose(p.addVectors(pts[i]!, pts[i + 1]!).multiplyScalar(0.5), turn, new THREE.Vector3(scale, scale, scale));
      mesh.setMatrixAt(i, m);
    }
    mesh.castShadow = true;
    mesh.frustumCulled = false;
    this.chain.add(mesh);
    // logs lashed in threes, where the chain comes down to the water
    const logs: THREE.BufferGeometry[] = [];
    for (const t of [0.34, 0.5, 0.66]) {
      const o = at(t);
      const ang = Math.atan2(b.x - a.x, b.z - a.z);
      for (const e of [-0.62, 0, 0.62]) {
        const log = new THREE.CylinderGeometry(0.3, 0.33, 2.3 + (e ? 0 : 0.3), 9).rotateZ(Math.PI / 2);
        logs.push(part(log, 0, 0, e, (_, ny) => 0.72 + 0.28 * Math.max(0, ny)).rotateY(ang).translate(o.x, Math.max(0.02, o.y - 0.62), o.z));
      }
    }
    // the ring in each tower that the last link hangs from
    for (const e of [a, b]) logs.push(part(new THREE.TorusGeometry(0.42, 0.13, 7, 16), 0, 0, 0, () => 0.7, Math.atan2(b.x - a.x, b.z - a.z)).translate(e.x, e.y, e.z));
    const floats = new THREE.Mesh(mergeGeometries(logs), this.built);
    floats.castShadow = floats.receiveShadow = true;
    this.chain.add(floats);
    this.group.add(this.chain);
    this.span = pts;
  }
  /** Where the links are, for whoever wants to check. */
  span: THREE.Vector3[] = [];

  /** The chain comes up out of the water as the map opens; 0 is below, 1 is in place. */
  raise(v: number) {
    this.chain.position.y = -3.4 * (1 - v);
    this.chain.visible = v > 0.01;
  }

  set(night: number, map: number) {
    this.night.value = night;
    this.sheets.forEach((m, i) => m.color.copy(DAY[i]!).lerp(NIGHT[i]!, night));
    this.built.color.copy(BUILT.day).lerp(BUILT.night, night);
    this.cast.opacity = map * (0.42 - night * 0.1);
    this.cast.color.copy(palette.deep).multiplyScalar(0.45);
  }

  dispose() {
    this.group.traverse((o) => {
      if (o instanceof THREE.Mesh) o.geometry.dispose();
    });
    this.sheets.forEach((m) => m.dispose());
    this.built.dispose();
    this.cast.dispose();
    this.shade.dispose();
  }
}
