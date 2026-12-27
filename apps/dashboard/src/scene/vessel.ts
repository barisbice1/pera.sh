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
  /** How hard it presses on toward its goal; less of it, and it does not run past. */
  press = 0.95;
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
  /** On a line: it keeps to its goal and heading however fast they move, forward or back. */
  towed = false;
  private e = new THREE.Euler(0, 0, 0, "YXZ");
  private wakeIn = 0;
  private ringIn = 0;
  /** heave, pitch and roll of the hull, each with its speed: it follows the water, a little late */
  private ride = { y: 0, vy: 0, p: 0, vp: 0, r: 0, vr: 0 };
  private settled = false;

  constructor(slip: Slip) {
    this.boat = new Boat(slip);
  }

  place(x: number, z: number, heading = 0) {
    this.pos.set(x, z);
    this.goal.set(x, z);
    this.vel.set(0, 0);
    this.heading = heading;
    this.settled = false;
  }

  sailTo(x: number, z: number, maxSpeed = this.maxSpeed) {
    this.goal.set(x, z);
    this.maxSpeed = maxSpeed;
    this.towed = false;
  }

  /** Hold it at a point that the page decides, not the wind. */
  tow(x: number, z: number, heading: number) {
    this.goal.set(x, z);
    this.restHeading = heading;
    this.towed = true;
  }

  /** Something touched it: it dips and comes back up. */
  nudge(v = 0.5) {
    this.ride.vy -= v;
    this.ride.vr += v * 1.6;
  }

  get arrived() {
    return this.pos.distanceTo(this.goal) < 0.18 && this.vel.length() < 0.12;
  }

  get speed() {
    return this.vel.length();
  }

  /** A floating thing is pulled toward the water under it and overshoots slightly. */
  private float(dt: number, y: number, p: number, r: number) {
    const o = this.ride;
    if (!this.settled) {
      Object.assign(o, { y, p, r, vy: 0, vp: 0, vr: 0 });
      this.settled = true;
      return;
    }
    const n = Math.max(1, Math.ceil(dt * 90));
    const h = dt / n;
    for (let i = 0; i < n; i++) {
      o.vy += ((y - o.y) * 46 - o.vy * 8.5) * h;
      o.vp += ((p - o.p) * 30 - o.vp * 5.2) * h;
      o.vr += ((r - o.r) * 24 - o.vr * 3.6) * h;
      o.y += o.vy * h;
      o.p += o.vp * h;
      o.r += o.vr * h;
    }
  }

  update(dt: number, t: number, ripples: Ripples, sun: THREE.Vector3, calm = 1) {
    const dx = this.goal.x - this.pos.x;
    const dz = this.goal.y - this.pos.y;
    const dist = Math.hypot(dx, dz);
    const want = Math.min(this.maxSpeed, dist * this.press);
    const k = 1 - Math.exp(-dt * 1.7);
    if (this.towed) {
      const pull = (1 - Math.exp(-dt * 8)) / Math.max(dt, 0.001);
      this.vel.set(dx * pull, dz * pull);
    } else {
      this.vel.x += ((dist > 0.001 ? (dx / dist) * want : 0) - this.vel.x) * k;
      this.vel.y += ((dist > 0.001 ? (dz / dist) * want : 0) - this.vel.y) * k;
    }
    this.pos.x += this.vel.x * dt;
    this.pos.y += this.vel.y * dt;
    const sp = this.vel.length();
    let turn = 0;
    const sailing = !this.towed && sp > 0.45 && (dist > 1.3 || this.restHeading === null);
    const aim = sailing ? Math.atan2(this.vel.x, this.vel.y) : this.restHeading;
    if (aim !== null) {
      let d = aim - this.heading;
      d = Math.atan2(Math.sin(d), Math.cos(d));
      const rate = sailing ? Math.min(1, sp) * 2.2  : this.towed ? 6 : 1.5;
      turn = d * (1 - Math.exp(-dt * rate));
      this.heading += turn;
    }

    const c = Math.cos(this.heading);
    const s = Math.sin(this.heading);
    // the same swell the water is drawn with, felt at the bow, the stern and both sides
    const k2 = this.scale;
    const at = (f: number, w: number) => waveHeight(this.pos.x + (s * f + c * w) * k2, this.pos.y + (c * f - s * w) * k2, t);
    const bow = at(0.85, 0);
    const stern = at(-0.85, 0);
    const right = at(0, 0.42);
    const left = at(0, -0.42);
    const h = (bow + stern + right + left) / 4;
    const pitch = -Math.atan2(bow - stern, 1.7 * k2) * calm - Math.min(sp, 3) * 0.035;
    const roll = Math.atan2(right - left, 0.84 * k2) * 0.85 * calm - Math.max(-3, Math.min(3, turn / Math.max(dt, 0.001))) * 0.09;
    this.float(dt, h, pitch, roll);
    const g = this.boat.group;
    g.visible = this.visible;
    g.position.set(this.pos.x, this.ride.y - 0.02, this.pos.y);
    this.e.set(this.ride.p, this.heading, this.ride.r);
    g.quaternion.setFromEuler(this.e);
    if (this.open > 0) {
      const o = this.open;
      const up = o * o * (3 - 2 * o);
      g.position.lerp(this.sheetAt, up);
      g.quaternion.slerp(this.sheetQuat, up);
    }
    this.boat.fold(1 - Math.max(0, Math.min(1, (this.open - 0.28) / 0.72)));
    g.scale.setScalar(this.scale);
    const [gx, gz] = waveSlope(this.pos.x, this.pos.y, t);
    this.boat.light(sun, waveHeight(this.pos.x, this.pos.y, t), gx, gz);

    if (this.open < 0.05 && this.visible) {
      this.wakeIn -= dt * (0.6 + sp * 5);
      if (this.wakeIn < 0) {
        this.wakeIn = 0.16;
        const st = 0.006 + Math.min(sp, 2.4) * 0.017;
        ripples.poke(this.pos.x + s * 1.0 * this.scale, this.pos.y + c * 1.0 * this.scale, 0.3 * this.scale, st);
        ripples.poke(this.pos.x - s * 0.8 * this.scale, this.pos.y - c * 0.8 * this.scale, 0.36 * this.scale, -st * 0.6);
      }
      // at rest it still breathes, and that is enough for a ring now and then
      this.ringIn -= dt;
      if (this.ringIn < 0 && sp < 0.4) {
        this.ringIn = 0.55;
        const push = Math.min(0.012, 0.004 + Math.abs(this.ride.vy) * 0.05);
        for (const f of [0.62, 0, -0.62]) ripples.poke(this.pos.x + s * f * this.scale, this.pos.y + c * f * this.scale, 0.34 * this.scale, push);
      }
    }
  }
}
