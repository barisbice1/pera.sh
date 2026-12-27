// Day and night of the same water. Day is built around Aqua Splash (PANTONE 14-4812,
// about #85CED1) over turquoise; night keeps the hue and takes the sun away.
import * as THREE from "three";

const day = { top: "#97d6db", haze: "#def3f4", shallow: "#80c9cd", deep: "#2a97a3", glow: "#d9f7f3", sun: "#fff4e0", metal: "#5d6e74", paper: "#f0ece2", ink: "#06343b", lamp: "#0d1010" };
const night = { top: "#020f14", haze: "#0a2e36", shallow: "#14626c", deep: "#03202a", glow: "#5cc9cb", sun: "#dcf7f4", metal: "#a9cdd1", paper: "#dfe6e2", ink: "#cdf3f0", lamp: "#c79a68" };

type Key = keyof typeof day;
const A = Object.fromEntries(Object.entries(day).map(([k, v]) => [k, new THREE.Color(v)])) as Record<Key, THREE.Color>;
const B = Object.fromEntries(Object.entries(night).map(([k, v]) => [k, new THREE.Color(v)])) as Record<Key, THREE.Color>;

export const palette = Object.fromEntries((Object.keys(day) as Key[]).map((k) => [k, new THREE.Color(day[k])])) as Record<Key, THREE.Color>;

/** 0 is noon, 1 is night. Everything that uses a palette colour holds a reference to it. */
let hour = 0;
export const paletteNight = () => hour;
export function setPaletteNight(n: number) {
  hour = n;
  for (const k of Object.keys(palette) as Key[]) palette[k].copy(A[k]).lerp(B[k], n);
}

export const SKY_GLSL = /* glsl */ `
uniform vec3 uTop, uHaze, uSunCol, uSun;
uniform float uNight;
vec3 skyColor(vec3 d) {
  float y = clamp(d.y, 0.0, 1.0);
  vec3 c = mix(uHaze, uTop, 1.0 - exp(-y * 3.4));
  float s = max(dot(d, uSun), 0.0);
  c += uSunCol * (pow(s, 22.0) * mix(0.26, 0.1, uNight) + pow(s, 5.0) * mix(0.1, 0.05, uNight));
  return c;
}
`;
