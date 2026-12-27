// The chain. Links hang from two anchors out of frame and are simulated as a rope; a
// windlass pays it out or hauls it in, and gravity, water and weight do the rest.
import * as THREE from "three";

import { palette } from "./palette";
import { withPasses } from "./passes";
import type { Ripples } from "./ripples";
import { waveHeight } from "./waves";

const D = 0.23; // bar thickness
const PITCH = D * 4; // inner length of a link: the distance between two links
const N = 35; // links
const L = N * PITCH;

/** A link: a round bar bent into a stadium. */
function linkGeometry(): THREE.BufferGeometry {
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
  return new THREE.TubeGeometry(new Stadium(), 72, D / 2, 18, true);
}

export interface Splash {
  (x: number, z: number, strength: number): void;
}

export class Chain {
  readonly mesh: THREE.InstancedMesh;
  readonly material: THREE.MeshStandardMaterial;
  /** 0 is up, 1 is down. The windlass follows this at its own speed. */
  target = 0;
  private paid = 0;
  private p = new Float32Array((N + 1) * 3);
  private q = new Float32Array((N + 1) * 3);
  private wet = new Float32Array(N + 1);
  private m = new THREE.Matrix4();
  private quat = new THREE.Quaternion();
  private roll = new THREE.Quaternion();
  private dir = new THREE.Vector3();
  private mid = new THREE.Vector3();
  private one = new THREE.Vector3(1, 1, 1);
  private X = new THREE.Vector3(1, 0, 0);

  constructor() {
    this.material = withPasses(new THREE.MeshStandardMaterial({ color: palette.metal, metalness: 1, roughness: 0.27, envMapIntensity: 1.25 }), true);
    this.material.color = palette.metal;
    this.mesh = new THREE.InstancedMesh(linkGeometry(), this.material, N);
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
    // the windlass: quick to let go, slower to haul in
    const speed = this.target > this.paid ? 1.15 : 0.8;
    const d = this.target - this.paid;
    this.paid += Math.sign(d) * Math.min(Math.abs(d), speed * dt);
    const before = this.p.slice();
    const steps = Math.max(1, Math.round(dt * 120));
    for (let i = 0; i < steps; i++) this.solve(1 / 120, time);
    for (let i = 1; i < N; i++) {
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

  private write() {
    for (let i = 0; i < N; i++) {
      const a = i * 3;
      this.dir.set(this.p[a + 3]! - this.p[a]!, this.p[a + 4]! - this.p[a + 1]!, this.p[a + 5]! - this.p[a + 2]!).normalize();
      this.mid.set((this.p[a]! + this.p[a + 3]!) / 2, (this.p[a + 1]! + this.p[a + 4]!) / 2, (this.p[a + 2]! + this.p[a + 5]!) / 2);
      this.quat.setFromUnitVectors(this.X, this.dir);
      this.roll.setFromAxisAngle(this.X, 0.5 + (i % 2) * (Math.PI / 2) + Math.sin(i * 12.9) * 0.09);
      this.quat.multiply(this.roll);
      this.m.compose(this.mid, this.quat, this.one);
      this.mesh.setMatrixAt(i, this.m);
    }
    this.mesh.instanceMatrix.needsUpdate = true;
  }
}
