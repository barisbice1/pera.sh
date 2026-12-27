// Water thrown up by the chain. Drops fly, fall, and leave a ring where they land.
import * as THREE from "three";

import { palette } from "./palette";
import type { Ripples } from "./ripples";

const MAX = 520;

export class Drops {
  readonly points: THREE.Points;
  private p = new Float32Array(MAX * 3);
  private v = new Float32Array(MAX * 3);
  private life = new Float32Array(MAX);
  private size = new Float32Array(MAX);
  private next = 0;
  readonly uniforms = { uScale: { value: 900 }, uCol: { value: palette.haze }, uGlow: { value: palette.glow } };

  constructor() {
    const g = new THREE.BufferGeometry();
    g.setAttribute("position", new THREE.BufferAttribute(this.p, 3).setUsage(THREE.DynamicDrawUsage));
    g.setAttribute("aSize", new THREE.BufferAttribute(this.size, 1).setUsage(THREE.DynamicDrawUsage));
    const m = new THREE.ShaderMaterial({
      transparent: true,
      depthWrite: false,
      uniforms: this.uniforms,
      vertexShader: /* glsl */ `attribute float aSize; uniform float uScale; void main(){ vec4 mv = modelViewMatrix * vec4(position, 1.0); gl_PointSize = aSize * uScale / -mv.z; gl_Position = projectionMatrix * mv; }`,
      fragmentShader: /* glsl */ `
        uniform vec3 uCol, uGlow;
        void main(){
          vec2 c = gl_PointCoord - 0.5; float d = length(c);
          if (d > 0.5) discard;
          float rim = smoothstep(0.18, 0.5, d);
          float spec = smoothstep(0.16, 0.0, length(c - vec2(-0.13, -0.16)));
          vec3 col = mix(uGlow * 0.75, uCol, 1.0 - rim) + spec;
          gl_FragColor = vec4(col, smoothstep(0.5, 0.42, d) * mix(0.5, 0.95, rim));
          #include <tonemapping_fragment>
          #include <colorspace_fragment>
        }`,
    });
    this.points = new THREE.Points(g, m);
    this.points.frustumCulled = false;
  }

  /** strength > 0 throws a crown of drops up; strength < 0 lets one drop fall from that height. */
  splash(x: number, z: number, strength: number) {
    if (strength < 0) return this.emit(x, -strength, z, 0, 0, 0, 0.035 + Math.random() * 0.02);
    const n = Math.round(4 + strength * 15);
    for (let i = 0; i < n; i++) {
      const a = Math.random() * Math.PI * 2;
      const r = 0.35 + Math.random() * 1.1;
      this.emit(x + Math.cos(a) * 0.18, 0.03, z + Math.sin(a) * 0.18, Math.cos(a) * r * strength * 1.2, (1.3 + Math.random() * 2.9) * Math.sqrt(strength), Math.sin(a) * r * strength * 1.2, 0.02 + Math.random() * Math.random() * 0.075);
    }
  }

  private emit(x: number, y: number, z: number, vx: number, vy: number, vz: number, s: number) {
    const i = this.next;
    this.next = (this.next + 1) % MAX;
    this.p.set([x, y, z], i * 3);
    this.v.set([vx, vy, vz], i * 3);
    this.size[i] = s;
    this.life[i] = 1;
  }

  update(dt: number, ripples: Ripples) {
    for (let i = 0; i < MAX; i++) {
      if (!this.life[i]) continue;
      const j = i * 3;
      this.v[j + 1]! -= 9.8 * dt;
      this.p[j]! += this.v[j]! * dt;
      this.p[j + 1]! += this.v[j + 1]! * dt;
      this.p[j + 2]! += this.v[j + 2]! * dt;
      if (this.p[j + 1]! < 0 && this.v[j + 1]! < 0) {
        this.life[i] = 0;
        ripples.poke(this.p[j]!, this.p[j + 2]!, 0.13, this.size[i]! * 0.32);
        this.size[i] = 0;
      }
    }
    this.points.geometry.attributes.position!.needsUpdate = true;
    this.points.geometry.attributes.aSize!.needsUpdate = true;
  }
}
