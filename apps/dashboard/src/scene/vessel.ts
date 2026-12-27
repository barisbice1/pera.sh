// A boat with somewhere to go. It steers toward a point, slows down before it arrives,
// rides the swell and draws a wake in the ripple tank.
import * as THREE from "three";

import { Boat, type Slip } from "./boat";
import type { Ripples } from "./ripples";
import { waveHeight, waveSlope } from "./waves";

export class Vessel {
  readonly boat: Boat;
  readonly pos = new THREE.Vector2();
  readonly vel = new THREE.Vector2();
  readonly goal = new THREE.Vector2();
  heading = 0;
  maxSpeed = 1.6;
  /** When set, the hull turns to this heading once it has stopped. */
  restHeading: number | null = null;
  /** 0 is a boat on the water; 1 is an open sheet held up at `sheetAt`, facing `sheetQuat`. */
  open = 0;
  readonly sheetAt = new THREE.Vector3();
  readonly sheetQuat = new THREE.Quaternion();
  get lift() {
    return this.open;
  }
  scale = 1;
  visible = true;
  private seed = Math.random() * 10;
  private e = new THREE.Euler(0, 0, 0, "YXZ");
  private wakeIn = 0;

  constructor(slip: Slip) {
    this.boat = new Boat(slip);
  }

  place(x: number, z: number, heading = 0) {
    this.pos.set(x, z);
    this.goal.set(x, z);
    this.vel.set(0, 0);
    this.heading = heading;
  }

  sailTo(x: number, z: number, maxSpeed = this.maxSpeed) {
    this.goal.set(x, z);
    this.maxSpeed = maxSpeed;
  }

  get arrived() {
    return this.pos.distanceTo(this.goal) < 0.18 && this.vel.length() < 0.12;
  }

  get speed() {
    return this.vel.length();
  }

  update(dt: number, t: number, ripples: Ripples) {
    const dx = this.goal.x - this.pos.x;
    const dz = this.goal.y - this.pos.y;
    const dist = Math.hypot(dx, dz);
    const want = Math.min(this.maxSpeed, dist * 0.95);
    const k = 1 - Math.exp(-dt * 1.7);
    this.vel.x += ((dist > 0.001 ? (dx / dist) * want : 0) - this.vel.x) * k;
    this.vel.y += ((dist > 0.001 ? (dz / dist) * want : 0) - this.vel.y) * k;
    this.pos.x += this.vel.x * dt;
    this.pos.y += this.vel.y * dt;
    const sp = this.vel.length();
    let turn = 0;
    const aim = sp > 0.22 ? Math.atan2(this.vel.x, this.vel.y) : this.restHeading;
    if (aim !== null) {
      let d = aim - this.heading;
      d = Math.atan2(Math.sin(d), Math.cos(d));
      const rate = sp > 0.22 ? Math.min(1, sp) * 2.2 : 0.8;
      turn = d * (1 - Math.exp(-dt * rate));
      this.heading += turn;
    }

    const h = waveHeight(this.pos.x, this.pos.y, t);
    const [gx, gz] = waveSlope(this.pos.x, this.pos.y, t);
    const c = Math.cos(this.heading);
    const s = Math.sin(this.heading);
    const pitch = -(gx * s + gz * c) * 0.9 - sp * 0.035;
    const rollWave = (gx * c - gz * s) * 1.1 + Math.sin(t * 1.3 + this.seed) * 0.035 - (turn / Math.max(dt, 0.001)) * 0.09;
    const g = this.boat.group;
    g.visible = this.visible;
    g.position.set(this.pos.x, h * 0.9 - 0.02, this.pos.y);
    this.e.set(pitch, this.heading, rollWave);
    g.quaternion.setFromEuler(this.e);
    if (this.open > 0) {
      const o = this.open;
      const up = o * o * (3 - 2 * o);
      g.position.lerp(this.sheetAt, up);
      g.quaternion.slerp(this.sheetQuat, up);
    }
    this.boat.fold(1 - Math.max(0, Math.min(1, (this.open - 0.28) / 0.72)));
    g.scale.setScalar(this.scale);

    if (this.open < 0.05 && this.visible) {
      this.wakeIn -= dt * (0.6 + sp * 5);
      if (this.wakeIn < 0) {
        this.wakeIn = 0.16;
        const st = 0.006 + sp * 0.017;
        ripples.poke(this.pos.x + s * 1.0 * this.scale, this.pos.y + c * 1.0 * this.scale, 0.3 * this.scale, st);
        ripples.poke(this.pos.x - s * 0.8 * this.scale, this.pos.y - c * 0.8 * this.scale, 0.36 * this.scale, -st * 0.6);
      }
    }
  }
}
