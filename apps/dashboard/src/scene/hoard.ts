// What the chain is there for: the money itself, lying on the floor of the harbour. The coins are
// drawn once into a picture of the floor, seen at the angle from which one looks through the
// surface, and the water reads that picture like it reads its sand. So they bend with the waves
// and the light runs over them, and a frame in which no coin moves costs one look at a texture.
import * as THREE from "three";

import { stampCoin, type CoinCode } from "@/brand/coins";

const MAX = 90;
/** How far the line of sight has moved over the floor for every unit that it goes down. */
const LEAN = 0.84;
/** Where the surface is, above the floor. */
const SURFACE = 2.5;
const THICK = 0.17;
/** A coin on its way down is seen further out than where it will lie, so the picture reaches further that way. */
const BACK = 0.95;
/** How much of a face lies inside the rim. */
const FACE = 0.87;

const KINDS: CoinCode[] = ["USDC", "XLM"];
const FIELD: Record<CoinCode, string> = { USDC: "#2169dc", XLM: "#26343a" };

/** How many coins stand for an amount: every one counts while there are few, and a fortune still fits. */
export const coinsFor = (amount: number, unit = 1) => (amount > 0 ? Math.min(MAX / 2, Math.ceil(4 * Math.log2(1 + amount / unit))) : 0);

interface Coin {
  kind: CoinCode;
  seat: number;
  x: number;
  z: number;
  /** what it rests on, and how it lies */
  y: number;
  lean: number;
  toward: number;
  turn: number;
  /** 0 is above the surface, 1 is at rest */
  down: number;
  wait: number;
  here: boolean;
  shade: number;
  /** who lies on whom */
  rank: number;
}

function rng(seed: number) {
  let s = seed;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

/** The faces of both coins side by side; white is what stands out. */
function faces(): THREE.CanvasTexture {
  const c = document.createElement("canvas");
  c.width = 512;
  c.height = 256;
  const g = c.getContext("2d")!;
  g.fillStyle = "#000";
  g.fillRect(0, 0, 512, 256);
  g.fillStyle = "#fff";
  KINDS.forEach((k, i) => stampCoin(g, k, 128 + i * 256, 128, k === "XLM" ? 306 : 256));
  const t = new THREE.CanvasTexture(c);
  t.anisotropy = 4;
  return t;
}

const PLACE = /* glsl */ `
attribute vec4 aAt;   // x, height, z, size
attribute vec4 aLie;  // lean, which way, turn, how much of it is there
vec3 lie(vec3 p) {
  float c = cos(aLie.z), s = sin(aLie.z);
  p.xz = mat2(c, -s, s, c) * p.xz;
  float d = cos(aLie.y), e = sin(aLie.y);
  vec3 axis = vec3(d, 0.0, e);
  return p * cos(aLie.x) + cross(axis, p) * sin(aLie.x) + axis * dot(axis, p) * (1.0 - cos(aLie.x));
}
vec4 seen(vec3 w) { return projectionMatrix * viewMatrix * vec4(w.x, w.y, w.z - w.y * ${LEAN.toFixed(2)}, 1.0); }
`;

export class Hoard {
  readonly texture: THREE.Texture;
  /** where on the floor its middle is */
  readonly at = new THREE.Vector2();
  private rt: THREE.WebGLRenderTarget;
  private scene = new THREE.Scene();
  private eye: THREE.OrthographicCamera;
  private coins: Coin[] = [];
  private where = new THREE.InstancedBufferAttribute(new Float32Array(MAX * 4), 4).setUsage(THREE.DynamicDrawUsage);
  private how = new THREE.InstancedBufferAttribute(new Float32Array(MAX * 4), 4).setUsage(THREE.DynamicDrawUsage);
  private look = new THREE.InstancedBufferAttribute(new Float32Array(MAX * 2), 2).setUsage(THREE.DynamicDrawUsage);
  private coin: THREE.InstancedBufferGeometry;
  private under: THREE.InstancedBufferGeometry;
  private print = faces();
  private moving = true;
  /** 0 hides all of it */
  on = 1;
  /** a coin went through the surface, here */
  onSurface: ((x: number, z: number) => void) | null = null;

  constructor(
    private renderer: THREE.WebGLRenderer,
    /** the part of the floor it covers, and the radius of a coin */
    readonly size: { w: number; l: number; r: number; spread: number },
    fine: boolean,
  ) {
    const px = fine ? 1536 : 896;
    this.rt = new THREE.WebGLRenderTarget(px, Math.round((px * size.l) / size.w), { samples: 4, generateMipmaps: true, minFilter: THREE.LinearMipmapLinearFilter, anisotropy: 8 });
    this.texture = this.rt.texture;
    this.eye = new THREE.OrthographicCamera(-size.w / 2, size.w / 2, size.l / 2, -size.l / 2, 0.1, 20);
    this.eye.position.y = 10;
    this.eye.up.set(0, 0, -1);
    this.eye.lookAt(0, 0, 0);
    this.eye.updateMatrixWorld();

    const instanced = (g: THREE.BufferGeometry) => {
      const i = new THREE.InstancedBufferGeometry();
      i.index = g.index;
      i.setAttribute("position", g.attributes.position!);
      i.setAttribute("normal", g.attributes.normal!);
      i.setAttribute("aAt", this.where);
      i.setAttribute("aLie", this.how);
      i.setAttribute("aLook", this.look);
      return i;
    };
    this.coin = instanced(new THREE.CylinderGeometry(1, 1, THICK, 56, 1));
    this.under = instanced(new THREE.PlaneGeometry(3.4, 3.4).rotateX(-Math.PI / 2));
    const metal = new THREE.ShaderMaterial({
      uniforms: { uFace: { value: this.print }, uA: { value: new THREE.Color(FIELD.USDC) }, uB: { value: new THREE.Color(FIELD.XLM) } },
      vertexShader: /* glsl */ `
        ${PLACE}
        attribute vec2 aLook;
        varying vec3 vP, vN, vW; varying vec2 vLook; varying float vThere;
        void main() {
          vP = position; vLook = aLook; vThere = aLie.w;
          vN = lie(normal);
          vW = lie(position) * aAt.w + aAt.xyz;
          gl_Position = seen(vW);
        }`,
      fragmentShader: /* glsl */ `
        uniform sampler2D uFace; uniform vec3 uA, uB;
        varying vec3 vP, vN, vW; varying vec2 vLook; varying float vThere;
        float face(vec2 p) { p = clamp(p / ${FACE.toFixed(2)}, -0.98, 0.98); return texture2D(uFace, vec2((p.x * 0.5 + 0.5) * 0.5 + vLook.x * 0.5, 0.5 - p.y * 0.5)).r; }
        // what polished metal shows: the light above, the dark floor around it, and a bright line between
        vec3 silver(vec3 n) {
          vec3 R = reflect(-normalize(vec3(0.0, 0.77, 0.64)), n);
          float up = smoothstep(-0.25, 0.95, R.y);
          float l = 0.2 + 0.5 * up + 0.42 * exp(-pow((R.y - 0.62 + R.x * 0.25) / 0.16, 2.0));
          return vec3(0.83, 0.95, 1.0) * l;
        }
        void main() {
          // the sand has closed over whatever lies deeper than the floor, not along a ruler
          float sand = 0.016 * (sin(vW.x * 23.0 + vW.z * 9.0) + sin(vW.x * 41.0 - vW.z * 27.0) * 0.6 + sin(vW.z * 63.0 + vW.x * 7.0) * 0.4);
          float above = vW.y - sand;
          if (above < 0.0) discard;
          vec3 n = normalize(vN);
          float r = length(vP.xz);
          vec3 col;
          float shine = 1.0;
          if (abs(vP.y) > ${(THICK / 2 - 0.004).toFixed(3)}) {
            float e = 0.022;
            float m = face(vP.xz) * step(r, ${FACE.toFixed(2)});
            vec2 slope = vec2(face(vP.xz + vec2(e, 0.0)) - face(vP.xz - vec2(e, 0.0)), face(vP.xz + vec2(0.0, e)) - face(vP.xz - vec2(0.0, e))) * step(r, 0.83);
            float rim = smoothstep(0.865, 0.88, r);
            // the field lies a little lower than the rim, and the rim is rounded off
            float ring = (smoothstep(0.85, 0.87, r) - smoothstep(0.87, 0.905, r)) * -1.1 + smoothstep(0.92, 1.0, r) * 1.1;
            vec2 out2 = vP.xz / max(r, 0.001);
            n = normalize(n + vec3(out2.x * ring - slope.x * 0.5, 0.0, out2.y * ring - slope.y * 0.5));
            shine = max(m, rim);
            col = mix(mix(uA, uB, vLook.x) * 1.12 + silver(n) * 0.05, silver(n) * 1.15, shine);
          } else {
            // the milled edge
            col = silver(n) * (0.5 + 0.4 * smoothstep(-0.4, 0.4, sin(atan(vP.z, vP.x) * 72.0)));
          }
          vec3 L = normalize(vec3(-0.42, 0.8, -0.3)), V = normalize(vec3(0.0, 0.77, 0.64));
          float d = max(dot(n, L), 0.0);
          float s = max(dot(n, normalize(L + V)), 0.0);
          col = col * (0.45 + 0.68 * d) * vLook.y + pow(s, 90.0) * mix(0.05, 0.4, shine);
          col *= 0.55 + 0.45 * smoothstep(0.0, 0.05, above);
          gl_FragColor = vec4(col * vThere, vThere);
        }`,
      blending: THREE.CustomBlending,
      blendSrc: THREE.OneFactor,
      blendDst: THREE.OneMinusSrcAlphaFactor,
      transparent: true,
    });
    const shade = new THREE.ShaderMaterial({
      vertexShader: /* glsl */ `
        ${PLACE}
        varying vec2 vQ; varying float vThere;
        void main() {
          vQ = position.xz;
          float high = max(aAt.y - ${THICK.toFixed(2)} * aAt.w, 0.0);
          // the higher it hangs, the paler and the wider
          vThere = aLie.w / (1.0 + high * 1.6);
          vec3 w = position * aAt.w * (1.0 + high * 0.25) + vec3(aAt.x + 0.1 * aAt.w, max(aAt.y - ${(THICK * 0.7).toFixed(3)} * aAt.w, 0.004), aAt.z + 0.12 * aAt.w);
          gl_Position = seen(w);
        }`,
      fragmentShader: /* glsl */ `varying vec2 vQ; varying float vThere; void main() { float r = length(vQ); gl_FragColor = vec4(0.0, 0.03, 0.04, (1.0 - smoothstep(0.72, 1.55, r)) * 0.62 * vThere); }`,
      transparent: true,
      depthWrite: false,
    });
    for (const [g, m, o] of [[this.coin, metal, 0], [this.under, shade, 1]] as const) {
      const mesh = new THREE.Mesh(g, m);
      mesh.frustumCulled = false;
      mesh.renderOrder = o;
      this.scene.add(mesh);
    }
  }

  /** So many of each. The ones that are new sink to the floor; the ones that go rise and are gone. */
  set(count: Record<CoinCode, number>, atOnce = false) {
    let queue = 0;
    for (const kind of KINDS) {
      const have = this.coins.filter((c) => c.kind === kind && c.here).sort((a, b) => a.rank - b.rank);
      for (let i = have.length; i > count[kind]; i--) {
        const c = have[i - 1]!;
        c.here = false;
        c.wait = queue++ * 0.07;
      }
      for (let i = 0, n = have.length; n < count[kind] && this.coins.length < MAX; i++) {
        // every coin has its own place, the same on every visit
        if (have.some((c) => c.seat === i)) continue;
        n++;
        const rand = rng((kind === "XLM" ? 9176 : 311) + i * 7919);
        rand();
        const a = rand() * Math.PI * 2;
        const far = Math.sqrt(-2 * Math.log(1 - rand() * 0.985)) * 0.42;
        this.coins.push({
          kind,
          seat: i,
          x: Math.cos(a) * far * this.size.spread,
          z: BACK + Math.sin(a) * far * this.size.spread * 0.6,
          y: 0,
          lean: 0,
          toward: rand() * Math.PI * 2,
          turn: (rand() - 0.5) * 2.4,
          down: atOnce ? 1 : 0,
          wait: atOnce ? 0 : queue++ * 0.07,
          here: true,
          shade: 0.84 + rand() * 0.24,
          rank: rand(),
        });
      }
    }
    this.settle();
    this.moving = true;
  }

  /** Let every coin rest on the ones that lie under it. */
  private settle() {
    const { r, w, l } = this.size;
    const done: Coin[] = [];
    const all = this.coins.filter((c) => c.here).sort((a, b) => a.rank - b.rank);
    for (const c of all) {
      const rand = rng(77 + Math.floor(c.rank * 1e6));
      rand();
      c.x = Math.max(-w / 2 + r * 1.6, Math.min(w / 2 - r * 1.6, c.x));
      c.z = Math.max(-l / 2 + r * 2.6, Math.min(l / 2 - r * 1.6, c.z));
      let top = 0;
      let on: Coin | null = null;
      for (const o of done) {
        const d = Math.hypot(o.x - c.x, o.z - c.z);
        if (d < r * 1.75 && o.y + THICK * r > top) {
          top = o.y + THICK * r;
          on = o;
        }
      }
      const deep = !on && rand() < 0.22;
      c.lean = on ? 0.1 + rand() * 0.24 : deep ? 0.24 + rand() * 0.2 : rand() * 0.07;
      // it leans off the one it lies on: the axis is square to the way down
      if (on) c.toward = Math.atan2(c.z - on.z, c.x - on.x) + Math.PI / 2;
      // one that is half in the sand still shows most of its face
      c.y = on ? top + r * 0.03 : deep ? Math.sin(c.lean) * r * 0.55 : THICK * r * 0.5 + Math.sin(c.lean) * r * 0.6 + 0.02;
      done.push(c);
    }
  }

  /** Where its picture lies: middle and size, as the water wants it. */
  frame(v: THREE.Vector4) {
    v.set(this.at.x, this.at.y - BACK, this.on > 0.002 ? this.size.w : 0, this.size.l);
  }

  /** Move what is moving. Draws only when something did. */
  update(dt: number) {
    if (!this.moving) return;
    let busy = false;
    const { r } = this.size;
    this.coins = this.coins.filter((c) => c.here || c.down > 0);
    this.coins.forEach((c, i) => {
      if (c.wait > 0) {
        c.wait -= dt;
        busy = true;
      } else if (c.here ? c.down < 1 : c.down > 0) {
        const was = c.down;
        c.down = c.here ? Math.min(1, c.down + dt / 1.35) : Math.max(0, c.down - dt / 1.1);
        if (c.here ? was === 0 : c.down === 0) this.onSurface?.(this.at.x + c.x, this.at.y - BACK + c.z);
        busy = true;
      }
      // it swings on its way through the water, less and less
      const up = 1 - (c.here ? 1 - (1 - c.down) * (1 - c.down) : c.down * c.down);
      const swing = Math.sin(c.down * 9 + i) * up;
      this.where.setXYZW(i, c.x + swing * 0.3 * r * 2, c.y + up * (SURFACE - c.y), c.z, r);
      this.how.setXYZW(i, c.lean + swing * 0.7, c.toward, c.turn + up * 2, Math.min(1, c.down * 7));
      this.look.setXY(i, c.kind === "XLM" ? 1 : 0, c.shade);
    });
    for (const a of [this.where, this.how, this.look]) a.needsUpdate = true;
    this.coin.instanceCount = this.under.instanceCount = this.coins.length;
    this.moving = busy;
    const was = this.renderer.getRenderTarget();
    this.renderer.setRenderTarget(this.rt);
    this.renderer.setClearColor(0x000000, 0);
    this.renderer.clear();
    this.renderer.render(this.scene, this.eye);
    this.renderer.setRenderTarget(was);
  }

  dispose() {
    this.rt.dispose();
    this.print.dispose();
    this.coin.dispose();
    this.under.dispose();
    this.scene.traverse((o) => o instanceof THREE.Mesh && (o.material as THREE.Material).dispose());
  }
}
