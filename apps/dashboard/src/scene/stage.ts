// The stage: one canvas, one stretch of water, a chain, some boats and a camera. It knows
// how to draw them; what happens is decided by whoever sets `director`.
import * as THREE from "three";

import shoreUrl from "@/assets/shore.png";

import { Chain } from "./chain";
import type { Slip } from "./boat";
import { Drops } from "./drops";
import { Hoard } from "./hoard";
import { Land } from "./land";
import { Pace } from "./pace";
import { palette, setPaletteNight } from "./palette";
import { PASS, passUniforms, withPasses } from "./passes";
import { Ripples } from "./ripples";
import { Headline, type Placed } from "./headline";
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

/** Steps between day and night for what the metal reflects. */
const DUSKS = 12;

/** The water never has more points than this for one of the page, nor more than this in all. */
const SEA = { fine: 1.3, most: 2_200_000 };

const idle = (f: () => void) => void (window.requestIdleCallback ? window.requestIdleCallback(f, { timeout: 1200 }) : window.setTimeout(f, 34));

export class Stage {
  readonly renderer: THREE.WebGLRenderer;
  readonly scene = new THREE.Scene();
  readonly camera = new THREE.PerspectiveCamera(34, 1, 0.1, 900);
  private tile = createTile();
  readonly chain = new Chain(this.tile);
  readonly drops = new Drops();
  readonly ripples: Ripples;
  /** The map of the Golden Horn; only a page that shows it asks for it. */
  land: Land | null = null;
  /** The money the chain is there for; only a page that shows it asks for it. */
  hoard: Hoard | null = null;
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
  /** How far the light on the sea floor steps back, for the parts of a page that are there to be read. */
  quiet = 0;
  /** Called once the boats and the camera are where this frame draws them. */
  settled: (() => void) | null = null;
  /** Called when the first picture is there. */
  up: (() => void) | null = null;
  /** Called when this machine cannot move the picture at all, whatever is given up. */
  tired: (() => void) | null = null;

  private water: ReturnType<typeof createWater>;
  private mirror = new THREE.PerspectiveCamera();
  private sunCam = new THREE.OrthographicCamera(-16, 16, 12, -12, 0.1, 60);
  private shadowM = new THREE.Matrix4();
  private rtReflect: THREE.WebGLRenderTarget;
  private rtRefract: THREE.WebGLRenderTarget;
  private rtShadow: THREE.WebGLRenderTarget;
  private rtSea: THREE.WebGLRenderTarget;
  private black = new THREE.MeshBasicMaterial({ color: "#ffffff", side: THREE.DoubleSide });
  private key = new THREE.DirectionalLight("#ffffff", 2.4);
  private fill = new THREE.HemisphereLight("#ffffff", "#7fd3d6", 1.25);
  /** A soft light from the visitor's side, so paper reads as paper against the sun. */
  private front = new THREE.DirectionalLight("#ffffff", 1.1);
  private pmrem: THREE.PMREMGenerator;
  private room = this.furnish();
  private envs: THREE.WebGLRenderTarget[] = [];
  private sign: THREE.Mesh | null = null;
  private signMat = withPasses(new THREE.MeshBasicMaterial({ transparent: true, depthWrite: false, fog: false, toneMapped: true }), false);
  private lettering: { above: Headline; below: Lettering } | null = null;
  private placed: Placed = { z: -7, width: 1, height: 1, lean: 0 };
  private below: Lettering | null = null;
  /** The patch of water the ripples, the fine grid and the shadows follow. */
  private focus = new THREE.Vector3();
  private raf = 0;
  private gone = false;
  private last = 0;
  private cur: View;
  private swayCur = { x: 0, y: 0 };
  private pace = new Pace();
  private going = false;
  private drawn = 0;
  /** What can wait until the picture has been moving for a while. */
  private later: Array<() => void> = [];
  private full = 1;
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
    // without a graphics card behind it this would freeze the page; then the page shows its still picture
    this.renderer = new THREE.WebGLRenderer({ canvas, antialias: true, powerPreference: "high-performance", failIfMajorPerformanceCaveat: true });
    this.renderer.debug.checkShaderErrors = import.meta.env.DEV;
    // not every browser owns up to it when asked that way
    const gl = this.renderer.getContext();
    const card = gl.getExtension("WEBGL_debug_renderer_info");
    if (/swiftshader|llvmpipe|softpipe|basic render|software/i.test(String(gl.getParameter(card ? card.UNMASKED_RENDERER_WEBGL : gl.RENDERER)))) {
      this.renderer.dispose();
      throw new Error("no graphics card");
    }
    this.renderer.toneMapping = THREE.NeutralToneMapping;
    this.renderer.autoClear = true;
    this.ripples = new Ripples(this.renderer);
    const rt = (w: number, h: number, depth = true) =>
      new THREE.WebGLRenderTarget(w, h, { type: THREE.HalfFloatType, format: THREE.RGBAFormat, depthBuffer: depth, samples: 0 });
    this.rtReflect = rt(8, 8);
    this.rtRefract = rt(8, 8);
    this.rtShadow = rt(768, 576, false);
    this.rtSea = new THREE.WebGLRenderTarget(8, 8);
    const shore = new THREE.TextureLoader().load(shoreUrl);
    shore.flipY = false;
    shore.generateMipmaps = true;

    this.night = this.nightTarget = opts.night ? 1 : 0;
    setPaletteNight(this.night);
    this.water = createWater(
      { ripple: this.ripples.texture, tile: this.tile, reflect: this.rtReflect.texture, refract: this.rtRefract.texture, shadow: this.rtShadow.texture, shore, sea: this.rtSea.texture },
      this.sun,
      this.shadowM,
      opts.dense ?? true,
    );
    this.scene.add(this.water.sky, this.water.skin, this.chain.mesh, this.drops.points, this.key, this.fill, this.front);
    this.front.position.set(3, 5, 12);
    this.front.layers.enableAll();
    this.chain.mesh.layers.enable(1);
    this.key.layers.enableAll();
    this.key.castShadow = true;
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
    this.soon(() => this.prepareDusk());
    document.addEventListener("visibilitychange", this.seen);
  }

  private seen = () => this.pace.again();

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

  /** Money on the floor of the harbour. */
  addHoard(size: Hoard["size"]): Hoard {
    const h = (this.hoard = new Hoard(this.renderer, size, this.opts.dense ?? this.size.w > 700));
    this.water.uniforms.uCoins.value = h.texture;
    h.onSurface = (x, z) => {
      this.ripples.poke(x, z, 0.2, 0.05);
      this.drops.splash(x, z, 0.12);
    };
    return h;
  }

  /** Do something that nobody sees yet once the picture has been moving for a while. */
  soon(f: () => void) {
    if (this.drawn >= 90) f();
    else this.later.push(f);
  }

  /** The map of the Golden Horn, once the first picture has had its time. */
  addLand(light: boolean) {
    this.soon(() => this.buildLand(light));
  }

  /** Build the map in the gaps between frames, then draw it once out of sight so that showing it costs nothing. */
  private buildLand(light: boolean) {
    if (this.land || this.gone) return;
    const land = (this.land = new Land(light));
    const work = land.build();
    const step = () => {
      if (this.gone) return;
      if (!work.next().done) return void idle(step);
      land.raise(1);
      land.set(this.night, 1);
      this.scene.add(land.group);
      const show = () => {
        if (this.gone) return;
        land.group.visible = true;
        // the only time the map's shadows are drawn: with the chain where it belongs
        const { chain } = this;
        chain.berth = land.berth;
        chain.moor = 1;
        chain.write();
        chain.mesh.castShadow = true;
        this.renderer.shadowMap.needsUpdate = true;
        const rt = new THREE.WebGLRenderTarget(16, 16);
        const eye = new THREE.PerspectiveCamera(34, 1, 0.1, 600);
        eye.position.set(17, 200, 110);
        eye.lookAt(17, 0, 6);
        this.renderer.setRenderTarget(rt);
        this.renderer.render(this.scene, eye);
        this.renderer.setRenderTarget(null);
        rt.dispose();
        land.group.visible = false;
        chain.moor = 0;
        chain.write();
      };
      land.group.visible = true;
      const compiled = this.renderer.compileAsync(this.scene, this.camera);
      land.group.visible = false;
      void compiled.then(() => idle(show));
    };
    idle(step);
  }

  /** Put the headline in the water. Call once the display font is ready, and again when the layout flips. */
  setWords(above: string[], below: string[]) {
    this.lettering?.above.dispose();
    this.lettering?.below.texture.dispose();
    this.lettering = { above: new Headline(above), below: letter(below) };
    this.signMat.map = this.lettering.above.texture;
    this.signMat.color = palette.ink;
    this.signMat.needsUpdate = true;
    if (!this.sign) {
      this.sign = new THREE.Mesh(this.lettering.above.geometry, this.signMat);
      this.sign.layers.enable(1);
      this.sign.frustumCulled = false;
      this.scene.add(this.sign);
    }
    this.sign.geometry = this.lettering.above.geometry;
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

  /** Lay the drowned word in the middle of a stretch of open water, as large as fits. */
  fitBelow(z: number, w: number, l: number) {
    if (!this.below) return;
    const stretch = Math.min(1.75, Math.max(1.05, (l / w) * this.below.ratio));
    this.placeBelow(0, z, Math.min(w, (l / stretch) * this.below.ratio), stretch);
  }

  /** Where the leaning words are, how wide and how far back they lean (radians); where the drowned ones are, how wide and how stretched. */
  placeWords(a: { z: number; width: number; y?: number; stretch: number; lean: number }, b: { z: number; width: number; stretch: number }) {
    if (!this.lettering || !this.sign) return;
    const h = (a.width / this.lettering.above.ratio) * a.stretch;
    this.sign.scale.set(a.width, h, 1);
    this.placed = { z: a.z, width: a.width, height: h, lean: a.lean };
    // the foot of the letters stays on the water at z; the rest leans back from there
    this.sign.rotation.x = -a.lean;
    this.sign.position.set(0, (h / 2) * Math.cos(a.lean) + (a.y ?? 0.05), a.z - (h / 2) * Math.sin(a.lean));
    this.placeBelow(0, b.z, b.width, b.stretch);
  }

  /** The room the metal reflects: sky, a big soft window behind, water below. */
  private furnish() {
    const scene = new THREE.Scene();
    const sky = { a: { value: new THREE.Color() }, b: { value: new THREE.Color() }, c: { value: new THREE.Color() }, d: { value: new THREE.Color() } };
    const dome = new THREE.Mesh(
      new THREE.SphereGeometry(20, 32, 24),
      new THREE.ShaderMaterial({
        side: THREE.BackSide,
        uniforms: sky,
        vertexShader: "varying vec3 p; void main(){ p = normalize(position); gl_Position = projectionMatrix * modelViewMatrix * vec4(position,1.0); }",
        fragmentShader: "varying vec3 p; uniform vec3 a,b,c,d; void main(){ vec3 s = mix(a,b,smoothstep(0.0,0.8,p.y)); vec3 w = mix(c,d,smoothstep(0.0,-0.7,p.y)); gl_FragColor = vec4(mix(w*0.55,s,smoothstep(-0.04,0.04,p.y)),1.0); }",
      }),
    );
    scene.add(dome);
    const panel = (w: number, h: number, x: number, y: number, z: number, light: number) => {
      const m = new THREE.Mesh(new THREE.PlaneGeometry(w, h), new THREE.MeshBasicMaterial({ side: THREE.DoubleSide }));
      m.position.set(x, y, z);
      m.lookAt(0, 0, 0);
      scene.add(m);
      return { color: m.material.color, light };
    };
    return { scene, sky, panels: [panel(13, 5, -7, 9, -10, 9), panel(3, 12, 13, 5, 4, 4.5), panel(18, 1.6, 0, 6, 13, 3.2)] };
  }

  /** The reflection for one step between day and night, made once and kept. */
  private reflection(step: number): THREE.WebGLRenderTarget {
    const kept = this.envs[step];
    if (kept) return kept;
    const night = step / DUSKS;
    const { scene, sky, panels } = this.room;
    setPaletteNight(night);
    sky.a.value.copy(palette.haze);
    sky.b.value.copy(palette.top);
    sky.c.value.copy(palette.shallow);
    sky.d.value.copy(palette.deep);
    for (const p of panels) p.color.copy(palette.sun).multiplyScalar(p.light * (1 - night * 0.35));
    setPaletteNight(this.night);
    return (this.envs[step] = this.pmrem.fromScene(scene, 0.03, 0.1, 100, { size: 128 }));
  }

  private relight() {
    this.scene.environment = this.reflection(Math.round(this.night * DUSKS)).texture;
  }

  /** Make the other reflections between frames, so that nightfall has nothing left to build. */
  private prepareDusk() {
    let step = 0;
    const next = () => {
      if (this.gone || step > DUSKS) return;
      this.reflection(step++);
      idle(next);
    };
    idle(next);
  }

  resize(w: number, h: number) {
    this.size = { w, h };
    const cap = Math.sqrt(4_600_000 / Math.max(1, w * h));
    this.full = Math.min(window.devicePixelRatio || 1, 2, cap);
    this.applySize();
  }

  private applySize() {
    const { w, h } = this.size;
    const dpr = Math.max(Math.min(0.7, this.full), this.full * this.pace.other);
    this.renderer.setPixelRatio(dpr);
    this.renderer.setSize(w, h, false);
    this.camera.aspect = w / h;
    const pw = Math.round(w * dpr);
    const ph = Math.round(h * dpr);
    this.water.uniforms.uScreen.value.set(pw, ph);
    const fine = Math.min(dpr, Math.min(SEA.fine, this.full, Math.sqrt(SEA.most / Math.max(1, w * h))) * this.pace.sea);
    const sw = Math.max(1, Math.round(w * fine));
    const sh = Math.max(1, Math.round(h * fine));
    this.water.uniforms.uRes.value.set(sw, sh);
    this.rtSea.setSize(sw, sh);
    // only the water looks at these two, so they need no more points than it has
    this.rtRefract.setSize(sw, sh);
    this.rtReflect.setSize(Math.round(sw * 0.8), Math.round(sh * 0.8));
    this.drops.uniforms.uScale.value = ph * 1.5;
  }

  /** Where a point of the scene is on the page, in CSS pixels. */
  project(x: number, y: number, z: number): { x: number; y: number; behind: boolean } {
    this.tmp.set(x, y, z).project(this.camera);
    return { x: (this.tmp.x * 0.5 + 0.5) * this.size.w, y: (-this.tmp.y * 0.5 + 0.5) * this.size.h, behind: this.tmp.z > 1 };
  }

  /** Pixels per unit of the scene at a point. */
  zoomAt(x: number, y: number, z: number): number {
    const d = this.tmp.set(x, y, z).applyMatrix4(this.camera.matrixWorldInverse).z;
    return this.size.h / (2 * Math.tan((this.camera.fov * Math.PI) / 360) * Math.max(0.5, -d));
  }

  /** The point of the water under a point of the page, in CSS pixels. */
  under(px: number, py: number): THREE.Vector3 | null {
    return this.waterAt((px / this.size.w) * 2 - 1, 1 - (py / this.size.h) * 2);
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
    if (this.going || this.pace.hopeless) return;
    this.going = true;
    const loop = (now: number) => {
      this.raf = requestAnimationFrame(loop);
      const raw = (now - this.last) / 1000;
      this.last = now;
      this.frame(Math.min(raw, 1 / 20), raw);
      if (this.drawn < 90 && ++this.drawn === 2) this.up?.();
      else if (this.drawn === 90) {
        this.drawn++;
        for (const f of this.later.splice(0)) f();
      }
    };
    void (this.compiled ??= this.prepare()).then(() => {
      if (this.gone || !this.going) return;
      this.pace.again();
      this.last = performance.now();
      cancelAnimationFrame(this.raf);
      this.raf = requestAnimationFrame(loop);
    });
  }

  stop() {
    this.going = false;
    cancelAnimationFrame(this.raf);
  }

  private compiled: Promise<unknown> | null = null;

  /** Have the shaders of everything there is so far made ready beside the page, not in the middle of its first frame. */
  prepare(): Promise<unknown> {
    const g = this.renderer;
    const make = (rt: THREE.WebGLRenderTarget | null, scene: THREE.Scene) => {
      g.setRenderTarget(rt);
      return g.compileAsync(scene, this.camera);
    };
    this.camera.layers.enableAll();
    const all = Promise.all([make(this.rtSea, this.water.sea), make(this.rtRefract, this.scene), make(null, this.scene)]);
    this.camera.layers.set(0);
    // some browsers never say when they are done
    return Promise.race([all.catch(() => undefined), new Promise((r) => window.setTimeout(r, 4000))]);
  }

  /** Jump the camera to where it is asked to be. */
  cut() {
    Object.assign(this.cur, this.view);
  }

  frame(dt: number, raw = dt) {
    if (this.pace.frame(raw * 1000)) {
      if (this.pace.hopeless) return void this.tired?.();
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

    // its ends reach the towers before the picture is wide enough to show that they were loose
    const wide = this.size.w / 2 / Math.max(0.01, this.zoomAt(0, 0, 0)) + Math.abs(this.cur.lx);
    this.chain.moor = this.chain.berth ? THREE.MathUtils.smoothstep(wide, 11.5, 15.5) : 0;
    this.chain.update(dt, t, this.ripples, (x, z, s) => this.drops.splash(x, z, s));
    for (const v of this.vessels) if (v.visible || v.boat.group.visible) v.update(dt, t, this.ripples, this.sun, this.opts.reduced ? 0.25 : 1);
    if (this.words.above > 0.002) this.lettering?.above.part(dt, this.placed, this.vessels);
    if (this.hoard && this.map < 0.9) {
      this.hoard.update(this.opts.reduced ? 9 : dt);
      this.hoard.frame(this.water.uniforms.uHoard.value);
      this.water.uniforms.uHoardOn.value = this.hoard.on;
    }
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
    this.settled?.();

    this.focus.set(0, 0, m0(c.lz));
    this.water.uniforms.uFocus.value.set(0, this.focus.z);
    const m = this.map;
    this.water.uniforms.uMap.value = m;
    this.water.uniforms.uQuiet.value = damp(this.water.uniforms.uQuiet.value, this.quiet, 2.2, dt);
    this.water.uniforms.uHazeR.value.set(12 + m * 560, 66 + m * 900);
    this.water.uniforms.uWordsOn.value = this.words.below;
    this.signMat.opacity = this.words.above;
    if (this.sign) this.sign.visible = this.words.above > 0.002;
    if (this.land?.ready) {
      this.land.group.visible = m > 0.002;
      if (m > 0.002) {
        this.land.set(this.night, m);
        this.land.raise(this.chain.moor * Math.min(1, m / 0.6));
      }
    }
    this.renderer.shadowMap.needsUpdate = false;

    this.key.position.copy(this.sun).multiplyScalar(300);
    this.key.color.copy(palette.sun);
    this.key.intensity = (2.5 - this.night * 1.3) * (1 - m * 0.12);
    this.fill.color.copy(palette.haze).lerp(white, m * (1 - this.night) * 0.9);
    this.fill.groundColor.copy(palette.shallow).lerp(white, m * (1 - this.night) * 0.7);
    this.fill.intensity = (1.5 - this.night * 0.75) * (1 - m * 0.62);

    this.front.intensity = (1.5 - this.night * 0.7) * (1 - m * 0.85);
    this.chain.material.emissive.copy(palette.sun).multiplyScalar(this.night * (0.03 + m * 0.3));
    const lamps = this.water.uniforms.uLamp.value;
    const hulls = this.water.uniforms.uHull.value;
    const afloat = this.vessels.filter((v) => v.visible);
    lamps.forEach((l, i) => {
      const v = afloat[i];
      if (v) l.set(v.pos.x, v.pos.y, v.visible ? Math.max(0, 1 - v.lift) : 0);
      // the direction of the keel, divided by the size of the boat
      if (v) hulls[i]!.set(v.pos.x, v.pos.y, Math.sin(v.heading) / v.scale, Math.cos(v.heading) / v.scale);
      else l.set(0, 0, 0);
    });

    this.draw();
    if (this.pace.asks) this.clock();
  }

  /** Find out when the graphics card is done with what it has just been given. */
  private clock() {
    const g = this.renderer.getContext() as WebGL2RenderingContext;
    const done = g.fenceSync(g.SYNC_GPU_COMMANDS_COMPLETE, 0);
    if (!done) return;
    g.flush();
    const t0 = performance.now();
    // messages, not timers: a browser that saves the battery lets those wait as well
    const { port1, port2 } = new MessageChannel();
    port1.onmessage = () => {
      const ms = performance.now() - t0;
      if (!this.gone && g.clientWaitSync(done, 0, 0) === g.TIMEOUT_EXPIRED && ms < 250) return port2.postMessage(0);
      port1.close();
      if (this.gone) return;
      g.deleteSync(done);
      this.pace.worked(ms);
    };
    port2.postMessage(0);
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

    // the picture: the sea first, then everything else around it
    passUniforms.uPass.value = PASS.main;
    camera.layers.set(0);
    g.setRenderTarget(this.rtSea);
    g.clear();
    g.render(this.water.sea, camera);
    g.setRenderTarget(null);
    g.render(scene, camera);
  }

  dispose() {
    this.gone = true;
    this.stop();
    document.removeEventListener("visibilitychange", this.seen);
    this.lettering?.above.dispose();
    this.lettering?.below.texture.dispose();
    this.land?.dispose();
    this.hoard?.dispose();
    for (const v of [...this.vessels]) this.removeVessel(v);
    this.ripples.dispose();
    this.rtReflect.dispose();
    this.rtRefract.dispose();
    this.rtShadow.dispose();
    this.rtSea.dispose();
    this.tile.dispose();
    for (const e of this.envs) e?.dispose();
    this.room.scene.traverse((o) => {
      if (!(o instanceof THREE.Mesh)) return;
      o.geometry.dispose();
      (o.material as THREE.Material).dispose();
    });
    this.pmrem.dispose();
    this.renderer.dispose();
  }
}
