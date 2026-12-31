// The water. Shallow and clear: you see a floor lit by a moving web of light, the chain's
// shadow on it, whatever is under the surface, and the sky and the chain mirrored on top.
//
// It is most of the work in a frame, so it is painted into a picture of its own that has fewer
// points than the screen. In the scene lies a skin of the same shape that only shows that picture,
// and what stands in the water still meets it along an edge as sharp as the screen allows.
import * as THREE from "three";

import { palette, SKY_GLSL } from "./palette";
import { AREA } from "./ripples";
import { WAVES_GLSL } from "./waves";

const VERT = /* glsl */ `
uniform float uTime;
uniform sampler2D uRipple;
uniform float uMap;
uniform vec2 uFocus;
varying vec3 vW;
varying float vH;
${WAVES_GLSL}
void main() {
  vec4 w = modelMatrix * vec4(position, 1.0);
  w.xz += uFocus * (1.0 - uMap);
  float h = waveH(w.xz, uTime);
  vec2 ruv = w.xz / ${AREA.toFixed(1)} + 0.5;
  h += texture2D(uRipple, ruv).r * (1.0 - smoothstep(10.0, 13.0, distance(w.xz, uFocus)));
  w.y += h * (1.0 - smoothstep(30.0, 70.0, distance(w.xz, uFocus))) * (1.0 - uMap);
  vW = w.xyz;
  vH = h;
  gl_Position = projectionMatrix * viewMatrix * w;
}`;

/** Colours as the screen wants them: the picture of the sea is kept that way, so it needs no more than eight bits.
    Materials that use this are not `toneMapped`, or three would bring the same functions a second time. */
const SHOWN = /* glsl */ `
#include <tonemapping_pars_fragment>
vec4 shown(vec3 c) { return sRGBTransferOETF(vec4(NeutralToneMapping(c), 1.0)); }
`;

const FRAG = /* glsl */ `
precision highp float;
${SHOWN}
uniform float uTime;
uniform vec2 uRes;
uniform sampler2D uRipple, uTile, uReflect, uRefract, uShadow;
uniform mat4 uShadowM;
uniform vec3 uShallow, uDeep, uGlow;
uniform float uMap, uQuiet;
uniform vec2 uHazeR, uFocus;
uniform sampler2D uShore, uWords;
uniform vec4 uWordsAt;
uniform float uWordsOn;
uniform vec3 uInk;
uniform vec3 uLamp[6];
uniform vec4 uHull[6];
uniform sampler2D uCoins;
uniform vec4 uHoard;
uniform float uHoardOn;
varying vec3 vW;
varying float vH;
${WAVES_GLSL}
${SKY_GLSL}

// sunlight gathered by the waves into a web on the floor. Water bends blue more than red, so
// the bright lines come apart a little at their edges.
vec3 web(vec2 p, float near) {
  float t = uTime;
  vec2 w = (texture2D(uTile, p * 0.06 + t * 0.007).ra - 0.5) * 0.11;
  vec2 qa = p * 0.125 + w + vec2(t * 0.013, t * 0.009);
  float a = texture2D(uTile, qa).b;
  float b = texture2D(uTile, p * 0.104 - w.yx + vec2(-t * 0.011, t * 0.014) + 0.37).b;
  vec3 a3 = vec3(a);
  if (near > 0.02) {
    vec2 o = vec2(0.0042, 0.0028) * near;
    a3.r = texture2D(uTile, qa - o).b;
    a3.b = texture2D(uTile, qa + o).b;
  }
  vec3 m = min(a3, vec3(b));
  return m * sqrt(sqrt(m)) * 1.9 + a3 * b * 0.7;
}

void main() {
  vec2 p = vW.xz;
  vec3 toCam = cameraPosition - vW;
  float dist = length(toCam);
  vec3 V = toCam / dist;

  // slopes: swell, then the ripple tank, then a fine skin
  vec2 g = waveG(p, uTime);
  vec2 ruv = p / ${AREA.toFixed(1)} + 0.5;
  float inside = 1.0 - smoothstep(10.0, 13.0, distance(p, uFocus));
  vec4 rc = vec4(0.0);
  vec2 rg = vec2(0.0);
  // the tank has no smaller copies of itself, so it may be read inside a branch
  if (inside > 0.0) {
    float tx = 1.0 / 384.0;
    rc = texture2D(uRipple, ruv);
    rg = vec2(texture2D(uRipple, ruv + vec2(tx, 0.0)).r - texture2D(uRipple, ruv - vec2(tx, 0.0)).r,
              texture2D(uRipple, ruv + vec2(0.0, tx)).r - texture2D(uRipple, ruv - vec2(0.0, tx)).r) / (2.0 * tx * ${AREA.toFixed(1)}) * inside;
    // a fast hull makes walls the mirror cannot show; keep them waves
    rg /= 1.0 + length(rg) * 1.6;
  }
  vec2 m = (texture2D(uTile, p * 0.13 + vec2(uTime * 0.014, uTime * 0.02)).rg - 0.5)
         + (texture2D(uTile, p.yx * 0.31 - vec2(uTime * 0.03, uTime * 0.018)).rg - 0.5) * 0.55
         + (texture2D(uTile, p * 0.83 + vec2(-uTime * 0.05, uTime * 0.042)).rg - 0.5) * 0.28;
  // close by, the wind's own small ripples: they come in patches, never everywhere at once
  float close = 1.0 - smoothstep(9.0, 24.0, dist);
  float gust = texture2D(uTile, p * 0.034 + vec2(uTime * 0.011, -uTime * 0.007)).a;
  if (close > 0.01) m += (texture2D(uTile, mat2(0.81, 0.59, -0.59, 0.81) * p * 1.37 + m * 0.05 + vec2(uTime * 0.09, uTime * 0.06)).rg - 0.5) * close * smoothstep(0.35, 0.8, gust) * 0.2;
  float micro = mix(0.2, 0.05, smoothstep(8.0, 55.0, dist));
  vec2 slope = g * mix(1.0, 0.5, smoothstep(20.0, 60.0, dist)) + rg * 1.5 + m * micro;
  vec3 N = normalize(vec3(-slope.x, 1.0, -slope.y));

  vec2 suv = gl_FragCoord.xy / uRes;
  float near = clamp(9.0 / dist, 0.25, 1.4);

  // what is under the surface: a floor that is paler in some places than in others. The chart hides it.
  vec3 light = vec3(0.0);
  vec3 body = uDeep;
  if (uMap < 0.999) {
    vec3 T = refract(-V, N, 0.752);
    float down = max(-T.y, 0.28);
    float depth = 2.5;
    vec2 fp = p + T.xz / down * depth;
    light = web(fp + slope * 0.7, close * (1.0 - uMap));
    vec4 sc = uShadowM * vec4(fp.x, -depth, fp.y, 1.0);
    vec2 su = sc.xy * 0.5 + 0.5 + slope * 0.012;
    float sh = 0.0;
    if (abs(sc.x) < 0.96 && abs(sc.y) < 0.96) for (int i = 0; i < 8; i++) {
      float a = float(i) * 0.7854;
      sh += texture2D(uShadow, su + vec2(cos(a), sin(a)) * (0.0035 + 0.0035 * mod(float(i), 2.0))).r;
    }
    sh *= 0.125;
    float path = depth / down;
    light *= (1.0 - smoothstep(12.0, 34.0, dist) * 0.8) * (1.0 - uQuiet);
    vec3 floorCol = uShallow * 0.9 + mix(uShallow, uSunCol, 0.55) * light * mix(0.4, 0.115, uNight);
    float shoal = texture2D(uTile, fp * 0.021 + 0.13).a;
    floorCol = mix(floorCol, mix(uShallow, uDeep, 0.85), smoothstep(0.5, 0.86, shoal) * 0.62);
    // sand: ribs left by the current, and grain
    float ribs = texture2D(uTile, fp * vec2(0.11, 0.42)).a * 0.6 + texture2D(uTile, mat2(0.66, 0.75, -0.75, 0.66) * fp * 0.37).a * 0.4;
    floorCol *= 1.0 + (ribs - 0.5) * 0.34 * close;
    // the coins lie on the sand. They are small, so the waves may only bend them a little
    if (uHoard.z > 0.0) {
      vec2 lens = g * 0.55 + rg * 0.8 + m * 0.022;
      vec3 S = refract(-V, normalize(vec3(-lens.x, 1.0, -lens.y)), 0.752);
      vec2 cu = (p + S.xz / max(-S.y, 0.28) * depth - uHoard.xy) / uHoard.zw;
      vec4 coin = texture2D(uCoins, clamp(vec2(cu.x, -cu.y) + 0.5, 0.0, 1.0));
      coin *= uHoardOn;
      // two metres of water take the red out of them and lay a little of their own colour over them
      vec3 lit = coin.rgb * vec3(0.8, 0.98, 1.0) * (mix(0.86, 0.3, uNight) + uSunCol * light * mix(1.35, 0.42, uNight));
      floorCol = floorCol * (1.0 - coin.a) + mix(lit, uShallow * coin.a, 0.1);
    }
    floorCol = mix(floorCol, uDeep * mix(0.98, 0.7, uNight), sh * 0.55);
    // red is the first colour the water keeps for itself
    body = mix(floorCol, uDeep, 1.0 - exp(-max(path - 2.4, 0.0) * vec3(0.26, 0.165, 0.15)));
    vec4 rfr = texture2D(uRefract, clamp(suv + N.xz * vec2(0.075, 0.05) * near, 0.002, 0.998));
    body = mix(body, rfr.rgb, rfr.a);
  }
  // seen from high up the sea is a chart: pale along the shore, deep in the middle, with
  // the coast repeated outward in thin lines
  if (uMap > 0.001) {
    float s = texture2D(uShore, p / 460.0 + 0.5).r;
    float off = s * s * 26.0 + (texture2D(uTile, p * 0.012 + uTime * 0.002).a - 0.5) * 0.7;
    vec3 chart = mix(mix(uShallow, uGlow, 0.35 * (1.0 - uNight)), mix(uDeep, uShallow, mix(0.42, 0.0, uNight)), smoothstep(0.0, 17.0, off));
    float px = fwidth(off);
    float ph = off / 2.3 - uTime * 0.055;
    float l = abs(fract(ph) - 0.5) * 2.3;
    float line = smoothstep(0.11 + px, 0.11, l) * exp(-off * 0.12) * smoothstep(0.2, 1.2, off);
    chart = mix(chart, uGlow, line * mix(0.8, 0.5, uNight));
    chart += uSunCol * (texture2D(uTile, p * 0.021 + uTime * 0.003).b * texture2D(uTile, p * 0.034 - uTime * 0.004).b) * mix(0.12, 0.04, uNight);
    body = mix(body, chart, uMap);
  }
  // words lying just under the surface
  if (uWordsOn > 0.001) {
    vec2 q = p + slope * 0.42;
    vec2 wu = (q - uWordsAt.xy) / uWordsAt.zw + 0.5;
    vec2 we = smoothstep(vec2(0.0), vec2(0.012), wu) * smoothstep(vec2(0.0), vec2(0.012), 1.0 - wu);
    float a = texture2D(uWords, clamp(vec2(wu.x, 1.0 - wu.y), 0.001, 0.999)).a * uWordsOn * we.x * we.y;
    body = mix(body, uInk * (0.92 + light.g * mix(0.7, 0.25, uNight)), a * 0.97);
  }
  // at night the boats carry a light, and the water around them catches it; by day and by
  // night a hull takes the sky away from the water it sits in
  float contact = 0.0;
  for (int i = 0; i < 6; i++) {
    if (uLamp[i].z < 0.01) continue;
    vec2 r = p + slope * 0.25 - uHull[i].xy;
    // along the keel, and across it
    vec2 k = vec2(dot(r, uHull[i].zw), dot(r, vec2(uHull[i].w, -uHull[i].z)));
    float e = length(k / vec2(0.98, 0.34));
    contact = max(contact, uLamp[i].z * exp(-max(e - 0.9, 0.0) * 2.1));
    if (uNight > 0.0) {
      float d2 = distance(p + slope * 1.6, uLamp[i].xy);
      body += vec3(1.0, 0.78, 0.5) * uLamp[i].z * uNight * (1.0 - uMap) * (1.0 - uQuiet * 0.95) * exp(-d2 * d2 * 0.55) * (0.22 + light.g * 0.3);
    }
  }
  body = mix(body, uDeep * mix(0.62, 0.8, uNight), contact * 0.62);
  // light through the crests
  body += uGlow * smoothstep(0.03, 0.2, vH) * 0.1;

  // what is on top of it
  float ndv = max(dot(N, V), 0.0);
  float F = 0.02 + 0.98 * pow(1.0 - ndv, 5.0);
  vec3 R = reflect(-V, N);
  R.y = abs(R.y);
  // thin cloud, so the surface has something to reflect
  float cloud = texture2D(uTile, R.xz / (R.y + 0.32) * 0.075 + uTime * 0.0012).a;
  vec3 sky = min(skyColor(R) * (0.86 + 0.3 * smoothstep(0.3, 0.75, cloud)), vec3(1.08));
  vec4 rfl = texture2D(uReflect, clamp(vec2(suv.x, 1.0 - suv.y) + N.xz * vec2(0.09, -0.12) * near, 0.002, 0.998));
  float mirror = clamp(F * 1.25 + 0.1, 0.0, 1.0);
  F *= 1.0 - uMap * 0.6;
  mirror *= 1.0 - uMap;
  vec3 col = mix(body, sky, F * (1.0 - contact * 0.7));
  col = mix(col, rfl.rgb, rfl.a * mirror);

  // sun on the skin of the water
  vec3 H = normalize(V + uSun);
  vec2 gl = g + rg * 0.3 + m * micro;
  float nh = max(dot(normalize(vec3(-gl.x, 1.0, -gl.y)), H), 0.0);
  col += uSunCol * (pow(nh, 900.0) * 2.4 + pow(nh, 160.0) * 0.12 * smoothstep(0.3, 0.7, gust) + pow(nh, 60.0) * 0.03) * mix(1.0, 0.6, uNight) * (1.0 - smoothstep(0.42, 0.6, V.y)) * (1.0 - uMap) * (1.0 - smoothstep(18.0, 60.0, dist) * 0.7);

  // a thin line of froth where the surface is moving fast
  float froth = smoothstep(0.035, 0.13, abs(rc.g) + max(rc.r, 0.0) * 0.5) * inside;
  col = mix(col, mix(vec3(0.93, 1.0, 0.99), uGlow, uNight) , froth * (0.35 + texture2D(uTile, p * 0.9).a * 0.4) * (1.0 - uQuiet * 0.8));

  vec3 far = skyColor(normalize(vec3(-V.x, 0.0, -V.z)));
  col = mix(col, far, smoothstep(uHazeR.x, uHazeR.y, dist));
  gl_FragColor = shown(col);
}`;

const SKIN_FRAG = /* glsl */ `
uniform sampler2D uSea;
uniform vec2 uScreen;
void main() { gl_FragColor = vec4(texture2D(uSea, gl_FragCoord.xy / uScreen).rgb, 1.0); }`;

const SKY_VERT = /* glsl */ `varying vec3 vD; void main(){ vD = position; vec4 p = projectionMatrix * mat4(mat3(viewMatrix)) * vec4(position, 1.0); gl_Position = p.xyww; }`;
const SKY_FRAG = /* glsl */ `
precision highp float;
varying vec3 vD;
${SHOWN}
${SKY_GLSL}
void main(){ gl_FragColor = shown(skyColor(normalize(vD))); }`;

export interface WaterTextures {
  ripple: THREE.Texture;
  tile: THREE.Texture;
  reflect: THREE.Texture;
  refract: THREE.Texture;
  shadow: THREE.Texture;
  shore: THREE.Texture;
  /** the picture the sea is painted into */
  sea: THREE.Texture;
}

export function createWater(tex: WaterTextures, sun: THREE.Vector3, shadowMatrix: THREE.Matrix4, dense: boolean) {
  const shared = {
    uTop: { value: palette.top },
    uHaze: { value: palette.haze },
    uSunCol: { value: palette.sun },
    uSun: { value: sun },
    uNight: { value: 0 },
  };
  const uniforms = {
    ...shared,
    uTime: { value: 0 },
    uRes: { value: new THREE.Vector2(1, 1) },
    uScreen: { value: new THREE.Vector2(1, 1) },
    uSea: { value: tex.sea },
    uRipple: { value: tex.ripple },
    uTile: { value: tex.tile },
    uReflect: { value: tex.reflect },
    uRefract: { value: tex.refract },
    uShadow: { value: tex.shadow },
    uShadowM: { value: shadowMatrix },
    uShallow: { value: palette.shallow },
    uDeep: { value: palette.deep },
    uGlow: { value: palette.glow },
    uMap: { value: 0 },
    uQuiet: { value: 0 },
    uHazeR: { value: new THREE.Vector2(12, 66) },
    uShore: { value: tex.shore },
    uWords: { value: null as THREE.Texture | null },
    uWordsAt: { value: new THREE.Vector4(0, 1.7, 8, 2) },
    uWordsOn: { value: 0 },
    uInk: { value: palette.ink },
    uLamp: { value: Array.from({ length: 6 }, () => new THREE.Vector3()) },
    uHull: { value: Array.from({ length: 6 }, () => new THREE.Vector4()) },
    uFocus: { value: new THREE.Vector2() },
    uCoins: { value: null as THREE.Texture | null },
    /** where the coins lie on the floor and how much of it they cover; no width, no coins */
    uHoard: { value: new THREE.Vector4() },
    uHoardOn: { value: 1 },
  };

  // A grid that is fine around the chain and coarse toward the horizon.
  const seg = dense ? 190 : 150;
  const geo = new THREE.PlaneGeometry(2, 2, seg, seg);
  const pos = geo.attributes.position as THREE.BufferAttribute;
  for (let i = 0; i < pos.count; i++) {
    const u = pos.getX(i);
    const v = pos.getY(i);
    const s = (k: number) => Math.sign(k) * (Math.abs(k) * 13 + Math.pow(Math.abs(k), 5) * 235);
    pos.setXYZ(i, s(u), 0, s(v));
  }
  geo.computeBoundingSphere();
  const { uTime, uRipple, uMap, uFocus, uSea, uScreen } = uniforms;
  const skin = new THREE.Mesh(
    geo,
    new THREE.ShaderMaterial({ vertexShader: VERT, fragmentShader: SKIN_FRAG, uniforms: { uTime, uRipple, uMap, uFocus, uSea, uScreen }, side: THREE.DoubleSide }),
  );
  skin.frustumCulled = false;
  const dome = () => {
    const sky = new THREE.Mesh(
      new THREE.SphereGeometry(50, 32, 20),
      new THREE.ShaderMaterial({ vertexShader: SKY_VERT, fragmentShader: SKY_FRAG, uniforms: shared, side: THREE.BackSide, depthWrite: false, toneMapped: false }),
    );
    sky.frustumCulled = false;
    sky.renderOrder = -1;
    return sky;
  };
  const deep = new THREE.Mesh(geo, new THREE.ShaderMaterial({ vertexShader: VERT, fragmentShader: FRAG, uniforms, side: THREE.DoubleSide, toneMapped: false }));
  deep.frustumCulled = false;
  const sea = new THREE.Scene();
  // the sky is in there too, so that the last row of water has something to run into
  sea.add(dome(), deep);
  return { skin, sky: dome(), sea, uniforms };
}
