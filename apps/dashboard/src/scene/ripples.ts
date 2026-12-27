// A small wave tank on the GPU. Anything that touches the water (a link, a hull, a drop,
// the visitor's cursor) pushes it down for a moment and the wave equation does the rest. The
// tank wraps around at its edges, so it can follow the camera anywhere.
import * as THREE from "three";

export const AREA = 26;
const RES = 384;
const MAX_IMPULSES = 24;

const VERT = /* glsl */ `varying vec2 vUv; void main(){ vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }`;
const FRAG = /* glsl */ `
precision highp float;
varying vec2 vUv;
uniform sampler2D uPrev;
uniform vec4 uImp[${MAX_IMPULSES}];
uniform int uCount;
uniform float uTexel;
void main(){
  vec2 c = texture2D(uPrev, vUv).rg;
  float n = texture2D(uPrev, vUv + vec2(0.0, uTexel)).r;
  float s = texture2D(uPrev, vUv - vec2(0.0, uTexel)).r;
  float e = texture2D(uPrev, vUv + vec2(uTexel, 0.0)).r;
  float w = texture2D(uPrev, vUv - vec2(uTexel, 0.0)).r;
  float vel = c.g + ((n + s + e + w) * 0.25 - c.r) * 1.35;
  vel *= 0.987;
  float h = (c.r + vel) * 0.9975;
  vec2 p = (vUv - 0.5) * ${AREA.toFixed(1)};
  for (int i = 0; i < ${MAX_IMPULSES}; i++) {
    if (i >= uCount) break;
    vec2 d = p - uImp[i].xy;
    d -= floor(d / ${AREA.toFixed(1)} + 0.5) * ${AREA.toFixed(1)};
    h -= uImp[i].w * exp(-dot(d, d) / (uImp[i].z * uImp[i].z));
  }
  gl_FragColor = vec4(h, vel, 0.0, 1.0);
}`;

export class Ripples {
  private a: THREE.WebGLRenderTarget;
  private b: THREE.WebGLRenderTarget;
  private queue: Array<[number, number, number, number]> = [];
  private mat: THREE.ShaderMaterial;
  private scene = new THREE.Scene();
  private cam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  private acc = 0;

  constructor(private renderer: THREE.WebGLRenderer) {
    const make = () =>
      new THREE.WebGLRenderTarget(RES, RES, { type: THREE.HalfFloatType, format: THREE.RGBAFormat, depthBuffer: false, magFilter: THREE.LinearFilter, minFilter: THREE.LinearFilter, wrapS: THREE.RepeatWrapping, wrapT: THREE.RepeatWrapping });
    this.a = make();
    this.b = make();
    this.mat = new THREE.ShaderMaterial({
      vertexShader: VERT,
      fragmentShader: FRAG,
      depthTest: false,
      depthWrite: false,
      uniforms: {
        uPrev: { value: this.a.texture },
        uImp: { value: Array.from({ length: MAX_IMPULSES }, () => new THREE.Vector4()) },
        uCount: { value: 0 },
        uTexel: { value: 1 / RES },
      },
    });
    this.scene.add(new THREE.Mesh(new THREE.PlaneGeometry(2, 2), this.mat));
  }

  get texture() {
    return this.a.texture;
  }

  /** Push the water down at a point; negative strength lifts it. */
  poke(x: number, z: number, radius: number, strength: number) {
    if (this.queue.length < 160) this.queue.push([x, z, radius, strength]);
  }

  step(dt: number) {
    this.acc = Math.min(this.acc + dt, 1 / 20);
    while (this.acc >= 1 / 90) {
      this.acc -= 1 / 90;
      const imp = this.mat.uniforms.uImp!.value as THREE.Vector4[];
      const batch = this.queue.splice(0, MAX_IMPULSES);
      batch.forEach((q, i) => imp[i]!.set(q[0], q[1], q[2], q[3]));
      this.mat.uniforms.uCount!.value = batch.length;
      this.mat.uniforms.uPrev!.value = this.a.texture;
      const prev = this.renderer.getRenderTarget();
      this.renderer.setRenderTarget(this.b);
      this.renderer.render(this.scene, this.cam);
      this.renderer.setRenderTarget(prev);
      [this.a, this.b] = [this.b, this.a];
    }
  }

  dispose() {
    this.a.dispose();
    this.b.dispose();
    this.mat.dispose();
  }
}
