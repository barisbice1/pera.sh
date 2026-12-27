// The water. Shallow and clear: you see a floor lit by a moving web of light, the chain's
// shadow on it, whatever is under the surface, and the sky and the chain mirrored on top.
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

const FRAG = /* glsl */ `
precision highp float;
uniform float uTime;
uniform vec2 uRes;
uniform sampler2D uRipple, uTile, uReflect, uRefract, uShadow;
uniform mat4 uShadowM;
uniform vec3 uShallow, uDeep, uGlow;
uniform float uMap;
uniform vec2 uHazeR, uFocus;
uniform sampler2D uShore, uWords;
uniform vec4 uWordsAt;
uniform float uWordsOn;
uniform vec3 uInk;
uniform vec3 uLamp[6];
varying vec3 vW;
varying float vH;
${WAVES_GLSL}
${SKY_GLSL}

float web(vec2 p) {
  float t = uTime;
  vec2 w = (texture2D(uTile, p * 0.06 + t * 0.007).ra - 0.5) * 0.11;
  float a = texture2D(uTile, p * 0.125 + w + vec2(t * 0.013, t * 0.009)).b;
  float b = texture2D(uTile, p * 0.104 - w.yx + vec2(-t * 0.011, t * 0.014) + 0.37).b;
  return pow(min(a, b), 1.25) * 1.9 + a * b * 0.7;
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
  float tx = 1.0 / 384.0;
  vec4 rc = texture2D(uRipple, ruv);
  vec2 rg = vec2(texture2D(uRipple, ruv + vec2(tx, 0.0)).r - texture2D(uRipple, ruv - vec2(tx, 0.0)).r,
                 texture2D(uRipple, ruv + vec2(0.0, tx)).r - texture2D(uRipple, ruv - vec2(0.0, tx)).r) / (2.0 * tx * ${AREA.toFixed(1)}) * inside;
  // a fast hull makes walls the mirror cannot show; keep them waves
  rg /= 1.0 + length(rg) * 1.6;
  vec2 m = (texture2D(uTile, p * 0.13 + vec2(uTime * 0.014, uTime * 0.02)).rg - 0.5)
         + (texture2D(uTile, p.yx * 0.31 - vec2(uTime * 0.03, uTime * 0.018)).rg - 0.5) * 0.55
         + (texture2D(uTile, p * 0.83 + vec2(-uTime * 0.05, uTime * 0.042)).rg - 0.5) * 0.28;
  float micro = mix(0.2, 0.05, smoothstep(8.0, 55.0, dist));
  vec2 slope = g * mix(1.0, 0.5, smoothstep(20.0, 60.0, dist)) + rg * 1.5 + m * micro;
  vec3 N = normalize(vec3(-slope.x, 1.0, -slope.y));

  vec2 suv = gl_FragCoord.xy / uRes;
  float near = clamp(9.0 / dist, 0.25, 1.4);

  // what is under the surface: a floor that is paler in some places than in others
  vec3 T = refract(-V, N, 0.752);
  float down = max(-T.y, 0.28);
  float depth = 2.5;
  vec2 fp = p + T.xz / down * depth;
  float light = web(fp + slope * 0.7);
  vec4 sc = uShadowM * vec4(fp.x, -depth, fp.y, 1.0);
  vec2 su = sc.xy * 0.5 + 0.5 + slope * 0.012;
  float sh = 0.0;
  for (int i = 0; i < 8; i++) {
    float a = float(i) * 0.7854;
    sh += texture2D(uShadow, su + vec2(cos(a), sin(a)) * (0.0035 + 0.0035 * mod(float(i), 2.0))).r;
  }
  vec2 se = step(abs(sc.xy), vec2(0.96));
  sh *= 0.125 * se.x * se.y;
  float path = depth / down;
  light *= 1.0 - smoothstep(12.0, 34.0, dist) * 0.8;
  vec3 floorCol = uShallow * 0.9 + mix(uShallow, uSunCol, 0.55) * light * mix(0.4, 0.13, uNight);
  float shoal = texture2D(uTile, fp * 0.021 + 0.13).a;
  floorCol = mix(floorCol, mix(uShallow, uDeep, 0.85), smoothstep(0.5, 0.86, shoal) * 0.62);
  floorCol = mix(floorCol, uDeep * mix(0.98, 0.7, uNight), sh * 0.55);
  vec3 body = mix(floorCol, uDeep, 1.0 - exp(-max(path - 2.4, 0.0) * 0.17));
  vec4 rfr = texture2D(uRefract, clamp(suv + N.xz * vec2(0.075, 0.05) * near, 0.002, 0.998));
  body = mix(body, rfr.rgb, rfr.a);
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
    body = mix(body, uInk * (0.92 + light * mix(0.7, 0.25, uNight)), a * 0.97);
  }
  // at night the boats carry a light, and the water around them catches it
  for (int i = 0; i < 6; i++) {
    float d2 = distance(p + slope * 1.6, uLamp[i].xy);
    body += vec3(1.0, 0.78, 0.5) * uLamp[i].z * uNight * exp(-d2 * d2 * 0.55) * (0.22 + light * 0.3);
  }
  // light through the crests
  body += uGlow * smoothstep(0.03, 0.2, vH) * 0.1;

  // what is on top of it
  float ndv = max(dot(N, V), 0.0);
  float F = 0.02 + 0.98 * pow(1.0 - ndv, 5.0);
  vec3 R = reflect(-V, N);
  R.y = abs(R.y);
  vec3 sky = min(skyColor(R), vec3(1.05));
  vec4 rfl = texture2D(uReflect, clamp(vec2(suv.x, 1.0 - suv.y) + N.xz * vec2(0.09, -0.12) * near, 0.002, 0.998));
  float mirror = clamp(F * 1.25 + 0.1, 0.0, 1.0);
  F *= 1.0 - uMap * 0.6;
  mirror *= 1.0 - uMap;
  vec3 col = mix(body, sky, F);
  col = mix(col, rfl.rgb, rfl.a * mirror);

  // sun on the skin of the water
  vec3 H = normalize(V + uSun);
  vec2 gl = g + rg * 0.3 + m * micro;
  float nh = max(dot(normalize(vec3(-gl.x, 1.0, -gl.y)), H), 0.0);
  col += uSunCol * (pow(nh, 620.0) * 1.5 + pow(nh, 90.0) * 0.05) * mix(1.0, 0.6, uNight) * (1.0 - smoothstep(0.42, 0.6, V.y)) * (1.0 - uMap) * (1.0 - smoothstep(18.0, 60.0, dist) * 0.7);

  // a thin line of froth where the surface is moving fast
  float froth = smoothstep(0.035, 0.13, abs(rc.g) + max(rc.r, 0.0) * 0.5) * inside;
  col = mix(col, mix(vec3(0.93, 1.0, 0.99), uGlow, uNight) , froth * (0.35 + texture2D(uTile, p * 0.9).a * 0.4));

  vec3 far = skyColor(normalize(vec3(-V.x, 0.0, -V.z)));
  col = mix(col, far, smoothstep(uHazeR.x, uHazeR.y, dist));
  gl_FragColor = vec4(col, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}`;

const SKY_VERT = /* glsl */ `varying vec3 vD; void main(){ vD = position; vec4 p = projectionMatrix * mat4(mat3(viewMatrix)) * vec4(position, 1.0); gl_Position = p.xyww; }`;
const SKY_FRAG = /* glsl */ `
precision highp float;
varying vec3 vD;
${SKY_GLSL}
void main(){
  gl_FragColor = vec4(skyColor(normalize(vD)), 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}`;

export interface WaterTextures {
  ripple: THREE.Texture;
  tile: THREE.Texture;
  reflect: THREE.Texture;
  refract: THREE.Texture;
  shadow: THREE.Texture;
  shore: THREE.Texture;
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
    uHazeR: { value: new THREE.Vector2(12, 66) },
    uShore: { value: tex.shore },
    uWords: { value: null as THREE.Texture | null },
    uWordsAt: { value: new THREE.Vector4(0, 1.7, 8, 2) },
    uWordsOn: { value: 0 },
    uInk: { value: palette.ink },
    uLamp: { value: Array.from({ length: 6 }, () => new THREE.Vector3()) },
    uFocus: { value: new THREE.Vector2() },
  };

  // A grid that is fine around the chain and coarse toward the horizon.
  const seg = dense ? 280 : 170;
  const geo = new THREE.PlaneGeometry(2, 2, seg, seg);
  const pos = geo.attributes.position as THREE.BufferAttribute;
  for (let i = 0; i < pos.count; i++) {
    const u = pos.getX(i);
    const v = pos.getY(i);
    const s = (k: number) => Math.sign(k) * (Math.abs(k) * 13 + Math.pow(Math.abs(k), 5) * 235);
    pos.setXYZ(i, s(u), 0, s(v));
  }
  geo.computeBoundingSphere();
  const mesh = new THREE.Mesh(geo, new THREE.ShaderMaterial({ vertexShader: VERT, fragmentShader: FRAG, uniforms, side: THREE.DoubleSide }));
  mesh.frustumCulled = false;

  const sky = new THREE.Mesh(
    new THREE.SphereGeometry(50, 32, 20),
    new THREE.ShaderMaterial({ vertexShader: SKY_VERT, fragmentShader: SKY_FRAG, uniforms: shared, side: THREE.BackSide, depthWrite: false }),
  );
  sky.frustumCulled = false;
  sky.renderOrder = -1;
  return { mesh, sky, uniforms };
}
