// A paper boat: one sheet, folded. The same points are a flat sheet or a boat, so a request
// can sail in, open into the page you sign, and fold itself up again.
import * as THREE from "three";

import { stampMark, type AgentMark } from "@/brand/agents";

import { folded, KEEL_Y, LIP, PEAK, SHEET_H, SHEET_W, TIP_Z, TROUGH } from "./fold";
import { paperFibre } from "./fibre";
import { palette, paletteNight } from "./palette";
import { withPasses } from "./passes";

export { SHEET_H, SHEET_W };

export interface Slip {
  title: string;
  lines: string[];
  /** whose mark is printed on the sail */
  mark?: AgentMark | null;
}

const PRINT_W = 1024;
const PRINT_H = 512;

/**
 * What was printed on the sheet before it was folded. White is ink. The top half lands on
 * both sides of the hull, the bottom half on both faces of the sail.
 */
function print(slip: Slip): THREE.CanvasTexture {
  const c = document.createElement("canvas");
  c.width = PRINT_W;
  c.height = PRINT_H;
  const g = c.getContext("2d")!;
  g.fillStyle = "#000";
  g.fillRect(0, 0, PRINT_W, PRINT_H);
  g.fillStyle = "#fff";
  g.textAlign = "center";
  g.textBaseline = "middle";
  // ink creeps a hair into the paper
  g.shadowColor = "#fff";
  g.shadowBlur = 2.5;
  g.font = "780 134px 'Mona Sans Variable', sans-serif";
  g.fillText(slip.title, PRINT_W / 2, PRINT_H * 0.148, PRINT_W * 0.8);
  g.shadowBlur = 1.5;
  let y = PRINT_H * 0.625;
  if (slip.mark) {
    stampMark(g, slip.mark, PRINT_W / 2, y + 8, 92);
    y += 86;
  }
  slip.lines.forEach((l, i) => {
    g.font = `${i ? 480 : 640} 38px 'Mona Sans Variable', sans-serif`;
    g.globalAlpha = i ? 0.75 : 0.9;
    g.fillText(l, PRINT_W / 2, y + i * 46, 300);
  });
  const t = new THREE.CanvasTexture(c);
  t.anisotropy = 8;
  return t;
}

const f = (n: number) => n.toFixed(4);

/** Paper, as far as the light is concerned. Everything here is worked out per pixel; nothing is another pass. */
const HEAD = /* glsl */ `
varying vec3 vB;
varying vec2 vQ, vS;
uniform sampler2D uPrint, uFibre;
uniform vec3 uSunB, uInkCol;
uniform vec4 uSea;
uniform float uFold, uLit;
float gFibre, gWet, gCrease;
// how much of the sun reaches a point of the boat, given what stands in between
float sunAt(vec3 b, float q) {
  float open = 1.0;
  // the sail: a triangle standing on the middle line
  float t = -b.x / (abs(uSunB.x) < 0.02 ? 0.02 : uSunB.x);
  vec3 h = b + uSunB * t;
  float soft = 0.012 + max(t, 0.0) * 0.07;
  float cover = smoothstep(-soft, soft, (${f(PEAK)} - h.y) * 0.93 - abs(h.z)) * smoothstep(0.02, 0.09, t);
  open *= 1.0 - cover * 0.86;
  // the wall on the sunny side, for anything below the rim and inside the hull
  if (q < ${f(LIP)} && b.y < 0.62) {
    float ty = max(0.0, 0.56 + 0.2 * pow(abs(b.z) / ${f(TIP_Z)}, 2.0) - b.y) / max(uSunB.y, 0.2);
    vec3 r = b + uSunB * ty;
    float gap = 0.55 * (1.0 - pow(min(1.0, abs(r.z) / ${f(TIP_Z)}), 1.75)) - abs(r.x);
    float s2 = 0.01 + ty * 0.07;
    open *= mix(0.2, 1.0, smoothstep(-s2, s2, gap));
  }
  return open;
}
// where the sheet was folded on the way to becoming a boat: how deep the mark is at a point
float mark(float d, float w) { return exp(-d * d / (w * w)); }
float creases(vec3 b, float q) {
  float wob = (texture2D(uFibre, b.zy * 0.21).r - 0.5) * 0.05;
  float z = b.z + wob;
  float c = mark(z, 0.011);
  if (q < ${f(TROUGH)}) c += 0.45 * mark((${f(PEAK)} - b.y) * 0.34 - abs(z), 0.009) + 0.3 * mark(b.y - 0.78 - z * 0.09, 0.008);
  else c += 0.6 * mark(abs(z) - 0.2 - (b.y + 0.17) * 1.02, 0.011) + 0.35 * mark(abs(z) - 1.02 + (b.y + 0.17) * 0.42, 0.009);
  return c;
}
// the same folds on the open sheet, where they stay: two rings, the cross and the corners
float memory(vec2 s, float q) {
  vec2 w = (texture2D(uFibre, s * 0.45).rg - 0.5) * 0.012;
  vec2 a = abs(s + w) * 2.0;
  float r = max(a.x, a.y);
  float c = mark(r - ${f(TROUGH)}, 0.0085) + 0.9 * mark(r - ${f(LIP)}, 0.0085);
  c += 0.8 * mark(a.y, 0.006) + 0.55 * mark(a.x, 0.007) * step(r, ${f(TROUGH)});
  return c + 0.5 * mark((a.x - a.y) * 0.7, 0.007) * smoothstep(0.03, 0.1, r);
}
`;

const VERT = /* glsl */ `
attribute vec3 aFlat;
attribute float aAo;
varying vec3 vB;
varying vec2 vQ, vS;
`;

function paper(uniforms: Record<string, THREE.IUniform>): THREE.MeshStandardMaterial {
  const m = withPasses(new THREE.MeshStandardMaterial({ color: palette.paper, roughness: 0.9, metalness: 0, side: THREE.DoubleSide, envMapIntensity: 0.62, emissive: palette.lamp }), false);
  const base = m.onBeforeCompile;
  m.onBeforeCompile = (s, r) => {
    base.call(m, s, r);
    Object.assign(s.uniforms, uniforms);
    s.vertexShader = s.vertexShader.replace("#include <common>", `#include <common>\n${VERT}\nattribute vec3 aBoat;`).replace("#include <begin_vertex>", "#include <begin_vertex>\nvB = aBoat;\nvQ = vec2(aFlat.z, aAo);\nvS = aFlat.xy;");
    s.fragmentShader = s.fragmentShader
      .replace("#include <common>", `#include <common>\n${HEAD}`)
      .replace(
        "#include <map_fragment>",
        /* glsl */ `
  float side = vB.x < 0.0 ? -1.0 : 1.0;
  // the grain belongs to the sheet, so it moves with it when it is folded and unfolded
  vec2 fuv = vS * vec2(1.7, 2.3) * 0.9;
  gFibre = texture2D(uFibre, fuv).r;
  float sea = uSea.x + uSea.y * (vWp.x - uSea.w) + uSea.z * (vWp.z - uHullZ);
  float wick = texture2D(uFibre, vec2(vB.z * 0.55 + side * 0.2, 0.3)).r;
  gWet = (1.0 - smoothstep(0.015 + wick * 0.05, 0.05 + wick * 0.17, vWp.y - sea)) * uFold;
  gCrease = mix(memory(vS, vQ.x), creases(vB, vQ.x), uFold);
  // the print, on the hull and on the sail, and its ghost on the back of the sheet
  float ink = 0.0;
  bool hull = vQ.x > ${f(LIP)};
  vec2 pu = hull ? vec2(0.5 - side * vB.z / 2.3, 0.5 + 0.5 * clamp((vB.y - ${f(KEEL_Y + 0.05)}) / 0.62, 0.0, 1.0))
                 : vec2(0.5 - side * vB.z / 2.0, 0.5 * clamp((vB.y - 0.06) / 1.0, 0.0, 1.0));
  if (hull || vQ.x < ${f(TROUGH)}) ink = texture2D(uPrint, clamp(pu, 0.002, 0.998)).r;
  // ink cracks a little where the paper was creased
  ink *= gl_FrontFacing ? 0.94 - gFibre * 0.2 - 0.3 * min(gCrease, 1.0) : mix(0.075, 0.1, uFold);
  diffuseColor.rgb *= (0.95 + gFibre * 0.09) * (1.0 - mix(0.1, 0.07, uFold) * min(gCrease, 1.0));
  // held up to be read it is out of the water's green light
  diffuseColor.rgb *= mix(vec3(1.09, 0.985, 1.0), vec3(1.0), max(uFold, uLit * uNightB));
  diffuseColor.rgb = mix(diffuseColor.rgb, uInkCol, ink);
  diffuseColor.rgb *= mix(vec3(1.0), vec3(0.7, 0.77, 0.78), gWet);`,
      )
      .replace("#include <roughnessmap_fragment>", "float roughnessFactor = mix(roughness + (gFibre - 0.5) * 0.16, 0.34, gWet * 0.85);")
      .replace(
        "#include <normal_fragment_maps>",
        /* glsl */ `
  {
    // fibre, and the faint waviness of a sheet that has been handled
    float hgt = gFibre * 0.006 * (1.0 - gWet * 0.6) + texture2D(uFibre, fuv * 0.13).r * 0.034 - gCrease * 0.0055;
    vec3 sx = dFdx(-vViewPosition), sy = dFdy(-vViewPosition);
    vec3 r1 = cross(sy, normal), r2 = cross(normal, sx);
    float det = dot(sx, r1) * faceDirection;
    vec3 gr = sign(det) * (dFdx(hgt) * r1 + dFdy(hgt) * r2);
    normal = normalize(abs(det) * normal - gr);
  }`,
      )
      .replace(
        "#include <lights_fragment_end>",
        /* glsl */ `#include <lights_fragment_end>
  #if NUM_DIR_LIGHTS > 0
  {
    vec3 L = directionalLights[0].direction;
    vec3 sun = directionalLights[0].color;
    float nl = dot(normal, L);
    float lit = mix(1.0, sunAt(vB, vQ.x), uFold);
    // the sail and the walls throw a soft shadow on the rest of the boat
    reflectedLight.directDiffuse -= (1.0 - lit) * max(nl, 0.0) * sun * BRDF_Lambert(material.diffuseColor);
    reflectedLight.directSpecular *= mix(1.0, lit, 0.7);
    #if NUM_DIR_LIGHTS > 1
    // paper has enough of its own light; it needs less of the one from the visitor's side
    reflectedLight.directDiffuse -= mix(0.3, 0.62, uFold) * max(dot(normal, directionalLights[1].direction), 0.0) * directionalLights[1].color * BRDF_Lambert(material.diffuseColor);
    #endif
    // light that comes through the sheet, and the shadow of whatever is behind it
    float layers = vQ.x < ${f(TROUGH)} ? 0.95 : hull ? 0.62 : 0.75;
    vec3 thr = pow(diffuseColor.rgb, vec3(1.5)) * (0.86 + gFibre * 0.28);
    reflectedLight.directDiffuse += max(-nl, 0.0) * sun * RECIPROCAL_PI * thr * mix(0.55, layers * lit, uFold) * (1.0 + gWet * 0.5);
  }
  #endif`,
      )
      .replace(
        "#include <aomap_fragment>",
        /* glsl */ `
  float ao = mix(1.0, vQ.y, uFold);
  // the sky is bright here; paper in its own shade should still look like shade
  reflectedLight.indirectDiffuse *= ao * mix(0.85, 0.66, uFold);
  reflectedLight.indirectSpecular *= ao * ao;
  reflectedLight.directDiffuse *= mix(1.0, ao, 0.35);`,
      )
      .replace(
        "#include <emissivemap_fragment>",
        /* glsl */ `
  // at night there is a small light in the hull; the ink stays dark against it
  vec3 dl = vB - vec3(0.0, 0.3, 0.1);
  float lamp = mix(0.72, 0.42 + 1.05 * exp(-dot(dl, dl) * 1.9), uFold);
  totalEmissiveRadiance *= mix(1.0, lamp * (0.92 + gFibre * 0.16), uLit) * (1.0 - ink * 0.85);`,
      )
      .replace("uniform float uFold, uLit;", "uniform float uFold, uLit, uHullZ, uNightB;");
  };
  m.customProgramCacheKey = () => "paper";
  // three copies the colours it is given; these two should follow the hour of the day
  m.color = palette.paper;
  m.emissive = palette.lamp;
  return m;
}

const RELIEF = 0.026;
/** What is left of the folds in the open sheet: each panel leans the way it did in the boat. */
function relief(q: number, x: number, z: number): number {
  const at = q < TROUGH ? 1 - (2 * q) / TROUGH : q < LIP ? -1 + (1.8 * (q - TROUGH)) / (LIP - TROUGH) : 0.8 - (1.5 * (q - LIP)) / (1 - LIP);
  const corner = Math.abs(x * z) * 4;
  return RELIEF * at - 0.045 * corner * corner * (x * z > 0 ? 1 : 0.45);
}

const smooth = (t: number) => t * t * (3 - 2 * t);
const clamp01 = (t: number) => Math.max(0, Math.min(1, t));

export class Boat {
  readonly group = new THREE.Group();
  readonly material: THREE.MeshStandardMaterial;
  private geo = new THREE.BufferGeometry();
  private pos: THREE.BufferAttribute;
  private folded = -1;
  private u = {
    uPrint: { value: null as THREE.Texture | null },
    uFibre: { value: paperFibre() },
    uSunB: { value: new THREE.Vector3(0, 1, 0) },
    uInkCol: { value: new THREE.Color("#0b3b42") },
    uSea: { value: new THREE.Vector4() },
    uHullZ: { value: 0 },
    uNightB: { value: 0 },
    uFold: { value: 1 },
    uLit: { value: 1 },
  };
  private q = new THREE.Quaternion();

  constructor(slip: Slip, scale = 1) {
    const s = folded();
    this.pos = new THREE.BufferAttribute(new Float32Array(s.boat.length), 3).setUsage(THREE.DynamicDrawUsage);
    this.geo.setAttribute("position", this.pos);
    this.geo.setAttribute("aBoat", new THREE.BufferAttribute(s.boat, 3));
    this.geo.setAttribute("aFlat", new THREE.BufferAttribute(s.flat, 3));
    this.geo.setAttribute("aAo", new THREE.BufferAttribute(s.ao, 1));
    this.geo.setIndex(new THREE.BufferAttribute(s.index, 1));
    this.u.uPrint.value = print(slip);
    this.material = paper(this.u);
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
    this.u.uPrint.value?.dispose();
    this.u.uPrint.value = print(slip);
  }

  /** Where the sun stands and how high the water is, for this boat. */
  light(sun: THREE.Vector3, height: number, gx: number, gz: number) {
    this.u.uNightB.value = paletteNight();
    this.u.uSunB.value.copy(sun).applyQuaternion(this.q.copy(this.group.quaternion).invert());
    this.u.uSea.value.set(height, gx, gz, this.group.position.x);
    this.u.uHullZ.value = this.group.position.z;
  }

  /** 1 is a boat, 0 is a flat sheet. */
  fold(v: number) {
    if (Math.abs(v - this.folded) < 1e-4) return;
    this.folded = v;
    this.u.uFold.value = smooth(clamp01((v - 0.55) / 0.45));
    const { boat, flat } = folded();
    const a = this.pos.array as Float32Array;
    if (v >= 1) a.set(boat);
    else {
      const arc = Math.sin(clamp01(v) * Math.PI) * 0.24;
      for (let i = 0; i < a.length; i += 3) {
        const q = flat[i + 2]!;
        // the foot of the sail lets go last, the edge and the peak first
        const from = q < TROUGH ? 0.3 * (1 - q / TROUGH) : 0.27 * ((q - TROUGH) / (1 - TROUGH));
        const w = smooth(clamp01((v - from) / 0.71));
        const x = flat[i]! * SHEET_W;
        const z = flat[i + 1]! * SHEET_H;
        const lift = arc * (q * q * (0.75 + 1.6 * Math.abs(flat[i]! * flat[i + 1]!) * 4) - 0.12);
        a[i] = x + (boat[i]! - x) * w;
        // a sheet that has been a boat never lies quite flat again
        a[i + 1] = boat[i + 1]! * w + lift + relief(q, flat[i]!, flat[i + 1]!) * (1 - w);
        a[i + 2] = z + (boat[i + 2]! - z) * w;
      }
    }
    this.pos.needsUpdate = true;
    this.geo.computeVertexNormals();
  }

  dispose() {
    this.geo.dispose();
    this.u.uPrint.value?.dispose();
    this.material.dispose();
  }
}

