// The stage: one canvas, one stretch of water, a chain, some boats and a camera. It knows
// how to draw them; what happens is decided by whoever sets `director`.
import * as THREE from "three";

import shoreUrl from "@/assets/shore.png";

import { Chain } from "./chain";
import type { Slip } from "./boat";
import { Drops } from "./drops";
import { Land } from "./land";
import { palette, setPaletteNight } from "./palette";
import { PASS, passUniforms, withPasses } from "./passes";
import { Ripples } from "./ripples";
import { letter, type Lettering } from "./sign";
import { createTile } from "./tile";
import { Vessel } from "./vessel";
import { createWater } from "./water";

/** The focus only ever moves out to sea, and in steps of the grid's own size so the surface does not swim. */
const m0 = (z: number) => (z < -6 ? Math.round((z + 6) * 4) / 4 : 0);
const white = new THREE.Color("#ffffff");
const damp = (a: number, b: number, rate: number, dt: number) => a + (b - a) * (1 - Math.exp(-rate * dt));

export interface View {
  x: number;
  y: number;
  z: number;
  lx: number;
  ly: number;
  lz: number;
  fov: number;
}

export class Stage {
  readonly renderer: THREE.WebGLRenderer;
  readonly scene = new THREE.Scene();
  readonly camera = new THREE.PerspectiveCamera(34, 1, 0.1, 400);
  private tile = createTile();
  readonly chain = new Chain(this.tile);
  readonly drops = new Drops();
  readonly ripples: Ripples;
  readonly land = new Land();
  readonly vessels: Vessel[] = [];
  readonly sun = new THREE.Vector3(-0.44, 0.76, -0.5).normalize();
  /** Where the camera is being asked to be. */
  readonly view: View = { x: 0, y: 3.4, z: 11.5, lx: 0, ly: 0.2, lz: -1, fov: 34 };
  director: ((dt: number, t: number) => void) | null = null;
  time = 40;
  night = 0;
  nightTarget = 0;
  pointer = { x: 0, y: 0 };
  /** 0 is down on the water, 1 is the chart of the whole Golden Horn. */
  map = 0;
  /** How present the headline is: standing words, words under water. */
  words = { above: 0, below: 0 };
  /** How hard the camera follows the pointer. */
  sway = 1;

  private water: ReturnType<typeof createWater>;
  private mirror = new THREE.PerspectiveCamera();
  private sunCam = new THREE.OrthographicCamera(-16, 16, 12, -12, 0.1, 60);
  private shadowM = new THREE.Matrix4();
  private rtReflect: THREE.WebGLRenderTarget;
  private rtRefract: THREE.WebGLRenderTarget;
  private rtShadow: THREE.WebGLRenderTarget;
  private black = new THREE.MeshBasicMaterial({ color: "#ffffff", side: THREE.DoubleSide });
  private key = new THREE.DirectionalLight("#ffffff", 2.4);
  private fill = new THREE.HemisphereLight("#ffffff", "#7fd3d6", 1.25);
  /** A soft light from the visitor's side, so paper reads as paper against the sun. */
  private front = new THREE.DirectionalLight("#ffffff", 1.1);
  private pmrem: THREE.PMREMGenerator;
  private envRT: THREE.WebGLRenderTarget | null = null;
  private envNight = -1;
  private sign: THREE.Mesh | null = null;
  private signMat = withPasses(new THREE.MeshBasicMaterial({ transparent: true, depthWrite: false, fog: false, toneMapped: true }), false);
  private lettering: { above: Lettering; below: Lettering } | null = null;
  private below: Lettering | null = null;
  private landShadow = false;
  /** The patch of water the ripples, the fine grid and the shadows follow. */
  private focus = new THREE.Vector3();
  private raf = 0;
  private last = 0;
  private cur: View;
  private swayCur = { x: 0, y: 0 };
  private slow = 0;
  private dpr = 1;
  private size = { w: 1, h: 1 };
  private ray = new THREE.Raycaster();
  private plane = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);
  private hit = new THREE.Vector3();
  private lastPoke = new THREE.Vector2(99, 99);
  private tmp = new THREE.Vector3();

  constructor(
    readonly canvas: HTMLCanvasElement,
    private opts: { reduced?: boolean; dense?: boolean; night?: boolean } = {},
  ) {
    this.renderer = new THREE.WebGLRenderer({ canvas, antialias: true, powerPreference: "high-performance" });
    this.renderer.toneMapping = THREE.NeutralToneMapping;
    this.renderer.autoClear = true;
    this.ripples = new Ripples(this.renderer);
    const rt = (w: number, h: number, depth = true) =>
      new THREE.WebGLRenderTarget(w, h, { type: THREE.HalfFloatType, format: THREE.RGBAFormat, depthBuffer: depth, samples: 0 });
    this.rtReflect = rt(8, 8);
    this.rtRefract = rt(8, 8);
    this.rtShadow = rt(768, 576, false);
    const shore = new THREE.TextureLoader().load(shoreUrl);
    shore.flipY = false;
    shore.generateMipmaps = true;

    this.night = this.nightTarget = opts.night ? 1 : 0;
    setPaletteNight(this.night);
    this.water = createWater(
      { ripple: this.ripples.texture, tile: this.tile, reflect: this.rtReflect.texture, refract: this.rtRefract.texture, shadow: this.rtShadow.texture, shore },
      this.sun,
      this.shadowM,
      opts.dense ?? true,
    );
    this.scene.add(this.water.sky, this.water.mesh, this.chain.mesh, this.drops.points, this.key, this.fill, this.front, this.land.group);
    this.front.position.set(3, 5, 12);
    this.front.layers.enableAll();
    this.chain.mesh.layers.enable(1);
    this.key.layers.enableAll();
    this.fill.layers.enableAll();
    this.mirror.layers.set(1);
    this.sunCam.layers.set(1);
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFShadowMap;
    this.renderer.shadowMap.autoUpdate = false;
    this.key.shadow.mapSize.set(2048, 2048);
    Object.assign(this.key.shadow.camera, { left: -170, right: 170, top: 150, bottom: -150, near: 1, far: 700 });
    this.key.shadow.bias = -0.0008;
    this.key.shadow.normalBias = 0.12;
    this.key.shadow.radius = 5;
    this.pmrem = new THREE.PMREMGenerator(this.renderer);
    this.cur = { ...this.view };
    this.relight();
  }

  addVessel(slip: Slip): Vessel {
    const v = new Vessel(slip);
    this.vessels.push(v);
    this.scene.add(v.boat.group);
    return v;
  }

  removeVessel(v: Vessel) {
    const i = this.vessels.indexOf(v);
    if (i >= 0) this.vessels.splice(i, 1);
    this.scene.remove(v.boat.group);
    v.boat.dispose();
  }

  /** Put the headline in the water. Call once the display font is ready, and again when the layout flips. */
  setWords(above: string[], below: string[]) {
    this.lettering?.above.texture.dispose();
    this.lettering?.below.texture.dispose();
    this.lettering = { above: letter(above), below: letter(below) };
    this.signMat.map = this.lettering.above.texture;
    this.signMat.color = palette.ink;
    this.signMat.needsUpdate = true;
    if (!this.sign) {
      this.sign = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), this.signMat);
      this.sign.layers.enable(1);
      this.sign.frustumCulled = false;
      this.scene.add(this.sign);
    }
    this.swapWords(null);
  }

  /** Show other words under the water, or null for the headline's own. */
  swapWords(l: Lettering | null) {
    const w = l ?? this.lettering?.below ?? null;
    this.below = w;
    this.water.uniforms.uWords.value = w?.texture ?? null;
  }

  placeBelow(x: number, z: number, width: number, stretch: number) {
    if (this.below) this.water.uniforms.uWordsAt.value.set(x, z, width, (width / this.below.ratio) * stretch);
  }

  /** Where the standing words are and how wide; where the drowned ones are, how wide and how stretched. */
  placeWords(a: { z: number; width: number; y?: number }, b: { z: number; width: number; stretch: number }) {
    if (!this.lettering || !this.sign) return;
    const h = a.width / this.lettering.above.ratio;
    this.sign.scale.set(a.width, h, 1);
    this.sign.position.set(0, h / 2 + (a.y ?? 0.05), a.z);
    this.placeBelow(0, b.z, b.width, b.stretch);
  }

  /** The room the metal reflects: sky, a big soft window behind, water below. */
  private relight() {
    if (Math.abs(this.envNight - this.night) < 0.06 && this.envRT) return;
    this.envNight = this.night;
    const s = new THREE.Scene();
    const dome = new THREE.Mesh(
      new THREE.SphereGeometry(20, 32, 24),
      new THREE.ShaderMaterial({
        side: THREE.BackSide,
        uniforms: { a: { value: palette.haze.clone() }, b: { value: palette.top.clone() }, c: { value: palette.shallow.clone() }, d: { value: palette.deep.clone() } },
        vertexShader: "varying vec3 p; void main(){ p = normalize(position); gl_Position = projectionMatrix * modelViewMatrix * vec4(position,1.0); }",
        fragmentShader: "varying vec3 p; uniform vec3 a,b,c,d; void main(){ vec3 s = mix(a,b,smoothstep(0.0,0.8,p.y)); vec3 w = mix(c,d,smoothstep(0.0,-0.7,p.y)); gl_FragColor = vec4(mix(w*0.55,s,smoothstep(-0.04,0.04,p.y)),1.0); }",
      }),
    );
    const panel = (w: number, h: number, x: number, y: number, z: number, i: number) => {
      const m = new THREE.Mesh(new THREE.PlaneGeometry(w, h), new THREE.MeshBasicMaterial({ color: palette.sun.clone().multiplyScalar(i), side: THREE.DoubleSide }));
      m.position.set(x, y, z);
      m.lookAt(0, 0, 0);
      s.add(m);
    };
    const k = 1 - this.night * 0.35;
    panel(13, 5, -7, 9, -10, 9 * k);
    panel(3, 12, 13, 5, 4, 4.5 * k);
    panel(18, 1.6, 0, 6, 13, 3.2 * k);
    s.add(dome);
    const rt = this.pmrem.fromScene(s, 0.03);
    this.scene.environment = rt.texture;
    this.envRT?.dispose();
    this.envRT = rt;
    s.traverse((o) => {
      if (o instanceof THREE.Mesh) {
        o.geometry.dispose();
        (o.material as THREE.Material).dispose();
      }
    });
  }

  resize(w: number, h: number) {
    this.size = { w, h };
    const cap = Math.sqrt(4_600_000 / Math.max(1, w * h));
    this.dpr = Math.min(window.devicePixelRatio || 1, 2, cap);
    this.applySize();
  }

  private applySize() {
    const { w, h } = this.size;
    this.renderer.setPixelRatio(this.dpr);
    this.renderer.setSize(w, h, false);
    this.camera.aspect = w / h;
    const pw = Math.round(w * this.dpr);
    const ph = Math.round(h * this.dpr);
    this.water.uniforms.uRes.value.set(pw, ph);
    this.rtReflect.setSize(Math.round(pw / 2), Math.round(ph / 2));
    this.rtRefract.setSize(Math.round(pw / 1.5), Math.round(ph / 1.5));
    this.drops.uniforms.uScale.value = ph * 1.5;
  }

  /** Where a point of the scene is on the page, in CSS pixels. */
  project(x: number, y: number, z: number): { x: number; y: number; behind: boolean } {
    this.tmp.set(x, y, z).project(this.camera);
    return { x: (this.tmp.x * 0.5 + 0.5) * this.size.w, y: (-this.tmp.y * 0.5 + 0.5) * this.size.h, behind: this.tmp.z > 1 };
  }

  /** Where the pointer touches the water, or null. */
  waterAt(nx: number, ny: number): THREE.Vector3 | null {
    this.ray.setFromCamera(new THREE.Vector2(nx, ny), this.camera);
    return this.ray.ray.intersectPlane(this.plane, this.hit);
  }

  movePointer(clientX: number, clientY: number) {
    const nx = (clientX / this.size.w) * 2 - 1;
    const ny = -(clientY / this.size.h) * 2 + 1;
    this.pointer.x = nx;
    this.pointer.y = ny;
    const p = this.waterAt(nx, ny);
    if (p && Math.abs(p.x) < 12 && Math.abs(p.z - this.focus.z) < 11 && this.map < 0.3) {
      const d = Math.hypot(p.x - this.lastPoke.x, p.z - this.lastPoke.y);
      if (d > 0.14) {
        this.ripples.poke(p.x, p.z, 0.24, Math.min(0.03, 0.008 + d * 0.012));
        this.lastPoke.set(p.x, p.z);
      }
    }
  }

  start() {
    this.last = performance.now();
    const loop = (now: number) => {
      this.raf = requestAnimationFrame(loop);
      const raw = (now - this.last) / 1000;
      this.last = now;
      this.frame(Math.min(raw, 1 / 20), raw);
    };
    this.raf = requestAnimationFrame(loop);
  }

  stop() {
    cancelAnimationFrame(this.raf);
  }

  /** Jump the camera to where it is asked to be. */
  cut() {
    Object.assign(this.cur, this.view);
  }

  frame(dt: number, raw = dt) {
    // if the machine cannot keep up, give away pixels before smoothness
    this.slow = raw > 1 / 42 && raw < 0.2 ? this.slow + 1 : Math.max(0, this.slow - 0.5);
    if (this.slow > 45 && this.dpr > 0.9) {
      this.dpr = Math.max(0.85, this.dpr * 0.82);
      this.slow = 0;
      this.applySize();
    }
    this.time += dt;
    const t = this.time;
    this.director?.(dt, t);

    if (Math.abs(this.nightTarget - this.night) > 0.0005) {
      this.night = damp(this.night, this.nightTarget, 2.6, dt);
      if (Math.abs(this.nightTarget - this.night) < 0.002) this.night = this.nightTarget;
      setPaletteNight(this.night);
      this.relight();
    }
    this.water.uniforms.uNight.value = this.night;

    this.chain.update(dt, t, this.ripples, (x, z, s) => this.drops.splash(x, z, s));
    for (const v of this.vessels) v.update(dt, t, this.ripples);
    this.drops.update(dt, this.ripples);
    this.ripples.step(dt);
    this.water.uniforms.uRipple.value = this.ripples.texture;
    this.water.uniforms.uTime.value = t;

    // camera
    const r = 3.2;
    const c = this.cur;
    for (const k of Object.keys(c) as Array<keyof View>) c[k] = damp(c[k], this.view[k], r, dt);
    this.swayCur.x = damp(this.swayCur.x, this.pointer.x * this.sway, 2.4, dt);
    this.swayCur.y = damp(this.swayCur.y, this.pointer.y * this.sway, 2.4, dt);
    this.camera.fov = c.fov;
    this.camera.position.set(c.x + this.swayCur.x * 0.42, c.y + this.swayCur.y * 0.16, c.z);
    this.camera.up.set(0, 1, 0);
    this.camera.lookAt(c.lx + this.swayCur.x * 0.12, c.ly, c.lz);
    this.camera.updateProjectionMatrix();
    this.camera.updateMatrixWorld();

    this.focus.set(0, 0, m0(c.lz));
    this.water.uniforms.uFocus.value.set(0, this.focus.z);
    const m = this.map;
    this.water.uniforms.uMap.value = m;
    this.water.uniforms.uHazeR.value.set(12 + m * 250, 66 + m * 480);
    this.water.uniforms.uWordsOn.value = this.words.below;
    this.signMat.opacity = this.words.above;
    if (this.sign) this.sign.visible = this.words.above > 0.002;
    this.land.group.visible = m > 0.002;
    if (this.land.group.visible) this.land.setNight(this.night);
    this.renderer.shadowMap.needsUpdate = false;

    this.key.castShadow = true;
    this.key.position.copy(this.sun).multiplyScalar(300);
    this.key.color.copy(palette.sun);
    this.key.intensity = (2.5 - this.night * 1.3) * (1 - m * 0.3);
    this.fill.color.copy(palette.haze).lerp(white, m * (1 - this.night) * 0.9);
    this.fill.groundColor.copy(palette.shallow).lerp(white, m * (1 - this.night) * 0.7);
    this.fill.intensity = (1.5 - this.night * 0.75) * (1 - m * 0.5);

    this.front.intensity = (1.5 - this.night * 0.7) * (1 - m * 0.85);
    this.chain.material.emissive.copy(palette.sun).multiplyScalar(this.night * (0.03 + m * 0.85));
    const lamps = this.water.uniforms.uLamp.value;
    lamps.forEach((l, i) => {
      const v = this.vessels[i];
      if (v) l.set(v.pos.x, v.pos.y, v.visible ? Math.max(0, 1 - v.lift) * (1 - m) : 0);
      else l.set(0, 0, 0);
    });

    this.draw();
  }

  private draw() {
    const { renderer: g, scene, camera } = this;
    // shadow on the floor
    this.sunCam.position.copy(this.sun).multiplyScalar(30).add(this.focus);
    this.sunCam.lookAt(this.focus.x, -1, this.focus.z);
    this.sunCam.updateMatrixWorld();
    this.shadowM.multiplyMatrices(this.sunCam.projectionMatrix, this.sunCam.matrixWorldInverse);
    const env = scene.environment;
    g.setClearColor(0x000000, 0);
    scene.overrideMaterial = this.black;
    g.setRenderTarget(this.rtShadow);
    g.clear();
    g.render(scene, this.sunCam);
    scene.overrideMaterial = null;
    scene.environment = env;

    // mirror
    const m = this.mirror;
    m.fov = camera.fov;
    m.aspect = camera.aspect;
    m.near = camera.near;
    m.far = camera.far;
    m.updateProjectionMatrix();
    m.position.set(camera.position.x, -camera.position.y, camera.position.z);
    const d = camera.getWorldDirection(this.tmp);
    m.up.set(0, 1, 0);
    m.lookAt(m.position.x + d.x, m.position.y - d.y, m.position.z + d.z);
    m.updateMatrixWorld();
    passUniforms.uPass.value = PASS.reflect;
    g.setRenderTarget(this.rtReflect);
    g.clear();
    g.render(scene, m);

    // under the surface
    passUniforms.uPass.value = PASS.refract;
    camera.layers.set(1);
    g.setRenderTarget(this.rtRefract);
    g.clear();
    g.render(scene, camera);

    // the picture
    passUniforms.uPass.value = PASS.main;
    camera.layers.set(0);
    if (this.land.group.visible && !this.landShadow) {
      g.shadowMap.needsUpdate = true;
      this.landShadow = true;
    }
    g.setRenderTarget(null);
    g.render(scene, camera);
  }

  dispose() {
    this.stop();
    for (const v of [...this.vessels]) this.removeVessel(v);
    this.ripples.dispose();
    this.rtReflect.dispose();
    this.rtRefract.dispose();
    this.rtShadow.dispose();
    this.envRT?.dispose();
    this.pmrem.dispose();
    this.renderer.dispose();
  }
}
