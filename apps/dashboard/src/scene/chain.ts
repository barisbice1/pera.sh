// The chain. Links hang from two anchors out of frame and are simulated as a rope; a
// windlass pays it out or hauls it in, and gravity, water and weight do the rest.
import * as THREE from "three";

import { palette } from "./palette";
import { withPasses } from "./passes";
import type { Ripples } from "./ripples";
import { waveHeight } from "./waves";

const D = 0.23; // bar thickness
const PITCH = D * 4; // inner length of a link: the distance between two links
/** How many links there are, on the water and between the two towers alike: it is one chain. */
export const LINKS = 35;
const N = LINKS;
const L = N * PITCH;

/** A link: a round bar bent into a stadium. */
export function linkGeometry(AROUND = 80, SIDES = 16): { geo: THREE.BufferGeometry; pitch: number } {
  const r = D * 1.28; // radius of the bends (bar centre)
  const half = (PITCH + D) / 2 - r;
  class Stadium extends THREE.Curve<THREE.Vector3> {
    override getPoint(t: number, out = new THREE.Vector3()) {
      const straight = half * 2;
      const arc = Math.PI * r;
      const total = straight * 2 + arc * 2;
      let s = (((t % 1) + 1) % 1) * total;
      if (s < straight) return out.set(-half + s, r, 0);
      s -= straight;
      if (s < arc) return out.set(half + Math.sin(s / r) * r, Math.cos(s / r) * r, 0);
      s -= arc;
      if (s < straight) return out.set(half - s, -r, 0);
      s -= straight;
      return out.set(-half - Math.sin(s / r) * r, -Math.cos(s / r) * r, 0);
    }
  }
  const curve = new Stadium();
  const geo = new THREE.TubeGeometry(curve, AROUND, D / 2, SIDES, true);
  // forged, not extruded: the bar swells and thins, one side carries the weld that closed the
  // link, and the inside of each bend is worn flat by the next link
  const pos = geo.attributes.position as THREE.BufferAttribute;
  const shade = new Float32Array(pos.count);
  const c = new THREE.Vector3();
  const v = new THREE.Vector3();
  const total = half * 4 + Math.PI * r * 2;
  for (let i = 0; i < pos.count; i++) {
    const t = Math.floor(i / (SIDES + 1)) / AROUND;
    curve.getPoint(t, c);
    v.fromBufferAttribute(pos, i).sub(c);
    const s = ((t % 1) * total - half * 1.15) / 0.034;
    const seam = Math.exp(-s * s);
    const a = t * Math.PI * 2;
    let k = 1 + 0.018 * Math.sin(a * 3 + 1) + 0.011 * Math.sin(a * 7 + 2.4) + seam * 0.085 * (1 + 0.35 * Math.sin((i % (SIDES + 1)) * 2.1));
    // toward the middle of the link, and how far round the bend we are
    const inward = c.lengthSq() > 0 ? -(v.x * Math.sign(c.x) * Math.max(0, Math.abs(c.x) - half) + v.y * c.y) / (r * (D / 2)) : 0;
    const bend = Math.max(0, Math.min(1, (Math.abs(c.x) - half * 0.7) / (half * 0.3 + r)));
    k -= Math.max(0, inward) * bend * 0.07;
    // the next link sits in the bend and keeps the light out of it
    shade[i] = 1 - 0.78 * Math.pow(Math.max(0, inward * 0.6 + 0.4), 1.3) * Math.pow(bend, 0.7) - 0.12 * Math.max(0, inward) - seam * 0.1;
    v.multiplyScalar(k).add(c);
    pos.setXYZ(i, v.x, v.y, v.z);
  }
  geo.setAttribute("aShade", new THREE.BufferAttribute(shade, 1));
  const normals = geo.attributes.normal as THREE.BufferAttribute;
  const smooth = normals.clone();
  geo.computeVertexNormals();
  // the tube is closed: keep the original normals along its two seams, where averaging cannot reach
  for (let i = 0; i < pos.count; i++) {
    const ring = Math.floor(i / (SIDES + 1));
    if (ring === 0 || ring === AROUND || i % (SIDES + 1) === 0 || i % (SIDES + 1) === SIDES) normals.setXYZ(i, smooth.getX(i), smooth.getY(i), smooth.getZ(i));
  }
  return { geo, pitch: PITCH };
}

/** Old iron that lives in salt water: worn bright where it rubs, dull and a little brown where it does not. */
function iron(grain: THREE.Texture): THREE.MeshStandardMaterial {
  const m = withPasses(new THREE.MeshStandardMaterial({ color: palette.metal, metalness: 1, roughness: 0.27, envMapIntensity: 1.3 }), true);
  const base = m.onBeforeCompile;
  m.onBeforeCompile = (s, r) => {
    base.call(m, s, r);
    s.uniforms.uGrain = { value: grain };
    s.vertexShader = s.vertexShader
      .replace("#include <common>", "#include <common>\nattribute float aShade, aSeed;\nvarying vec2 vL;\nvarying vec2 vS;")
      .replace("#include <begin_vertex>", "#include <begin_vertex>\nvL = uv;\nvS = vec2(aShade, aSeed);");
    s.fragmentShader = s.fragmentShader
      .replace("#include <common>", "#include <common>\nvarying vec2 vL;\nvarying vec2 vS;\nuniform sampler2D uGrain;\nfloat gRust, gPit;")
      .replace(
        "#include <map_fragment>",
        /* glsl */ `
  // wrapped round the bar, whole numbers of tiles both ways, so there is no join
  vec2 a = vL.xy * vec2(4.0, 1.0) + vS.y * vec2(3.1, 0.7);
  float blot = texture2D(uGrain, a * 0.5 * vec2(1.0, 2.0)).a;
  gPit = texture2D(uGrain, a * 3.0 + 0.31).a;
  // rust starts where the light and the rubbing do not reach
  gRust = smoothstep(0.42, 0.78, blot * 0.62 + gPit * 0.38 + (1.0 - vS.x) * 0.34);
  float wetIron = 1.0 - smoothstep(0.05, 0.3 + blot * 0.16, vWp.y);
  diffuseColor.rgb *= 0.9 + 0.35 * blot;
  diffuseColor.rgb = mix(diffuseColor.rgb, diffuseColor.rgb * vec3(0.98, 0.62, 0.46) + vec3(0.018, 0.006, 0.0), gRust * 0.75);
  diffuseColor.rgb *= mix(1.0, 0.72, wetIron);`,
      )
      .replace("#include <roughnessmap_fragment>", "float roughnessFactor = clamp(roughness - 0.07 + gRust * 0.34 + (gPit - 0.5) * 0.2, 0.12, 0.9);\nroughnessFactor = mix(roughnessFactor, 0.13, wetIron * 0.75);")
      .replace("#include <metalnessmap_fragment>", "float metalnessFactor = metalness * (1.0 - gRust * 0.35);")
      .replace(
        "#include <normal_fragment_maps>",
        /* glsl */ `
  {
    // hammer marks and pitting
    float hgt = blot * 0.017 + gPit * 0.0045;
    vec3 sx = dFdx(-vViewPosition), sy = dFdy(-vViewPosition);
    vec3 r1 = cross(sy, normal), r2 = cross(normal, sx);
    float det = dot(sx, r1);
    normal = normalize(abs(det) * normal - sign(det) * (dFdx(hgt) * r1 + dFdy(hgt) * r2));
  }`,
      )
      .replace("#include <aomap_fragment>", "float ao = vS.x;\nreflectedLight.indirectDiffuse *= ao;\nreflectedLight.indirectSpecular *= ao * mix(1.0, 0.8, gRust);\nreflectedLight.directDiffuse *= mix(0.4, 1.0, ao);\nreflectedLight.directSpecular *= mix(0.25, 1.0, ao);");
  };
  m.customProgramCacheKey = () => "iron";
  // three copies the colour it is given; this one should follow the hour of the day
  m.color = palette.metal;
  return m;
}

export interface Splash {
  (x: number, z: number, strength: number): void;
}

export class Chain {
  readonly mesh: THREE.InstancedMesh;
  readonly material: THREE.MeshStandardMaterial;
  /** 0 is up, 1 is down. The windlass follows this at its own speed. */
  target = 0;
  /** Where it really hung: a point for every joint, from the Pera shore to the old city. */
  berth: THREE.Vector3[] | null = null;
  /** 0 is the chain on the water in front of you, 1 is the same chain made fast to its two towers. */
  moor = 0;
  private paid = 0;
  private p = new Float32Array((N + 1) * 3);
  private q = new Float32Array((N + 1) * 3);
  private wet = new Float32Array(N + 1);
  private m = new THREE.Matrix4();
  private quat = new THREE.Quaternion();
  private roll = new THREE.Quaternion();
  private dir = new THREE.Vector3();
  private mid = new THREE.Vector3();
  private size = new THREE.Vector3(1, 1, 1);
  private a = new THREE.Vector3();
  private b = new THREE.Vector3();
  private X = new THREE.Vector3(1, 0, 0);

  constructor(grain: THREE.Texture) {
    this.material = iron(grain);
    const link = linkGeometry().geo;
    link.setAttribute("aSeed", new THREE.InstancedBufferAttribute(Float32Array.from({ length: N }, (_, i) => (i * 0.61803) % 1), 1));
    this.mesh = new THREE.InstancedMesh(link, this.material, N);
    this.mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.mesh.frustumCulled = false;
    const [ax, ay, az, bx, by, bz] = this.anchors();
    for (let i = 0; i <= N; i++) {
      const t = i / N;
      this.p[i * 3] = ax + (bx - ax) * t;
      this.p[i * 3 + 1] = ay + (by - ay) * t - Math.sin(t * Math.PI) * 2.4;
      this.p[i * 3 + 2] = az + (bz - az) * t;
    }
    this.q.set(this.p);
    for (let i = 0; i < 900; i++) this.solve(1 / 120, 0);
    this.q.set(this.p);
    this.write();
  }

  private anchors(): [number, number, number, number, number, number] {
    // paying out = the two ends give a little toward the middle
    const e = this.paid;
    const half = L / 2 - 0.42 - e * 1.1;
    const y = 2.75 - e * 0.4;
    return [-half, y, 2.7, half, y - 0.15, -2.7];
  }

  /** 0 when the chain is up, 1 when it lies deep enough for a boat. */
  get lowered() {
    return this.paid;
  }

  heightAt(i: number) {
    return this.p[i * 3 + 1]!;
  }

  /** The point of the chain above a given x, for boats that lean on it. */
  zAt(x: number): number {
    for (let i = 0; i < N; i++) {
      const x0 = this.p[i * 3]!;
      const x1 = this.p[i * 3 + 3]!;
      if (x >= x0 && x <= x1) return this.p[i * 3 + 2]! + ((this.p[i * 3 + 5]! - this.p[i * 3 + 2]!) * (x - x0)) / (x1 - x0 || 1);
    }
    return 0;
  }

  /** Something leans on or hits the chain near x. */
  push(x: number, fz: number, fy = 0) {
    for (let i = 1; i < N; i++) {
      const d = Math.abs(this.p[i * 3]! - x);
      if (d < 1.6) {
        const k = 1 - d / 1.6;
        this.q[i * 3 + 2]! -= fz * k;
        this.q[i * 3 + 1]! -= fy * k;
      }
    }
  }

  private solve(dt: number, time: number) {
    const { p, q } = this;
    const g = -9.8 * dt * dt;
    for (let i = 1; i < N; i++) {
      const j = i * 3;
      const under = p[j + 1]! < waveHeight(p[j]!, p[j + 2]!, time);
      const drag = under ? 0.93 : 0.992;
      const vx = (p[j]! - q[j]!) * drag;
      const vy = (p[j + 1]! - q[j + 1]!) * drag;
      const vz = (p[j + 2]! - q[j + 2]!) * drag;
      q[j] = p[j]!;
      q[j + 1] = p[j + 1]!;
      q[j + 2] = p[j + 2]!;
      p[j]! += vx;
      p[j + 1]! += vy + g * (under ? 0.8 : 1);
      p[j + 2]! += vz + (under ? Math.sin(time * 0.7 + i * 0.4) * 0.00006 : 0);
    }
    const [ax, ay, az, bx, by, bz] = this.anchors();
    for (let k = 0; k < 46; k++) {
      p[0] = ax;
      p[1] = ay;
      p[2] = az;
      p[N * 3] = bx;
      p[N * 3 + 1] = by;
      p[N * 3 + 2] = bz;
      for (let i = 0; i < N; i++) {
        const a = i * 3;
        const b = a + 3;
        const dx = p[b]! - p[a]!;
        const dy = p[b + 1]! - p[a + 1]!;
        const dz = p[b + 2]! - p[a + 2]!;
        const d = Math.sqrt(dx * dx + dy * dy + dz * dz) || 1e-6;
        const diff = ((d - PITCH) / d) * 0.5;
        const wa = i === 0 ? 0 : i === N - 1 ? 2 : 1;
        const wb = i === N - 1 ? 0 : i === 0 ? 2 : 1;
        p[a]! += dx * diff * wa;
        p[a + 1]! += dy * diff * wa;
        p[a + 2]! += dz * diff * wa;
        p[b]! -= dx * diff * wb;
        p[b + 1]! -= dy * diff * wb;
        p[b + 2]! -= dz * diff * wb;
      }
    }
  }

  update(dt: number, time: number, ripples: Ripples, splash: Splash) {
    const near = this.moor < 0.5;
    // the windlass: quick to let go, slower to haul in
    const speed = this.target > this.paid ? 1.15 : 0.8;
    const d = this.target - this.paid;
    this.paid += Math.sign(d) * Math.min(Math.abs(d), speed * dt);
    const before = this.p.slice();
    const steps = Math.max(1, Math.round(dt * 120));
    for (let i = 0; i < steps; i++) this.solve(1 / 120, time);
    for (let i = 1; near && i < N; i++) {
      const j = i * 3;
      const x = this.p[j]!;
      const z = this.p[j + 2]!;
      if (Math.abs(x) > 12) continue;
      const wh = waveHeight(x, z, time);
      const was = before[j + 1]! - wh;
      const now = this.p[j + 1]! - wh;
      const v = (this.p[j + 1]! - before[j + 1]!) / dt;
      if (Math.abs(now) < 0.32) ripples.poke(x, z, 0.3, 0.0016 + Math.min(Math.abs(v), 3) * 0.012);
      if (was > -0.02 && now <= -0.02 && v < -0.5) {
        ripples.poke(x, z, 0.42, Math.min(0.24, -v * 0.07));
        splash(x, z, Math.min(1, -v * 0.32));
      }
      if (was < 0 && now >= 0 && v > 0.3) {
        this.wet[i] = 1;
        ripples.poke(x, z, 0.4, -Math.min(0.14, v * 0.06));
        splash(x, z, Math.min(0.5, v * 0.2));
      }
      if (this.wet[i]! > 0) {
        this.wet[i]! -= dt * 0.45;
        if (now > 0.1 && Math.random() < this.wet[i]! * dt * 9) splash(x + (Math.random() - 0.5) * 0.6, z, -Math.max(0.05, this.p[j + 1]! - D));
      }
    }
    this.write();
  }

  /** A joint of the chain, wherever it is between the water and the towers. */
  private joint(i: number, out: THREE.Vector3): THREE.Vector3 {
    out.fromArray(this.p, i * 3);
    return this.moor > 0 && this.berth ? out.lerp(this.berth[i]!, this.moor) : out;
  }

  /** Put the links where the joints are. */
  write() {
    const { a, b } = this;
    const m = this.berth ? this.moor : 0;
    this.joint(0, a);
    for (let i = 0; i < N; i++) {
      this.joint(i + 1, b);
      this.dir.subVectors(b, a);
      const long = this.dir.length() / PITCH;
      this.dir.normalize();
      this.mid.addVectors(a, b).multiplyScalar(0.5);
      this.quat.setFromUnitVectors(this.X, this.dir);
      this.roll.setFromAxisAngle(this.X, 0.5 - m * 0.25 + (i % 2) * (Math.PI / 2) + Math.sin(i * 12.9) * 0.09 * (1 - m));
      this.quat.multiply(this.roll);
      // from high up it has to be a little stouter to be seen at all
      this.size.set(1 + (long - 1) * m, 1 + m * 0.42, 1 + m * 0.42);
      this.m.compose(this.mid, this.quat, this.size);
      this.mesh.setMatrixAt(i, this.m);
      a.copy(b);
    }
    this.mesh.instanceMatrix.needsUpdate = true;
  }
}
