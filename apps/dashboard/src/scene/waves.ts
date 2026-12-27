// The swell, written once and used twice: in the water's shader and on the CPU, where
// boats and chain links ask how high the water is under them.

/** direction x, direction z, amplitude, wavelength (m), speed (rad/s), phase */
export const WAVES: ReadonlyArray<readonly [number, number, number, number, number, number]> = [
  [0.28, 0.96, 0.062, 11.0, 0.95, 0.0],
  [-0.62, 0.78, 0.04, 6.3, 1.25, 1.7],
  [0.85, 0.53, 0.026, 3.9, 1.6, 4.1],
  [-0.2, -0.98, 0.014, 2.3, 2.1, 2.6],
  [0.97, -0.24, 0.008, 1.45, 2.7, 5.2],
];

export function waveHeight(x: number, z: number, t: number): number {
  let h = 0;
  for (const [dx, dz, a, len, w, ph] of WAVES) h += a * Math.sin(((dx * x + dz * z) * Math.PI * 2) / len + t * w + ph);
  return h;
}

/** Slope of the water at a point: [dh/dx, dh/dz]. */
export function waveSlope(x: number, z: number, t: number): [number, number] {
  let gx = 0;
  let gz = 0;
  for (const [dx, dz, a, len, w, ph] of WAVES) {
    const k = (Math.PI * 2) / len;
    const c = a * k * Math.cos((dx * x + dz * z) * k + t * w + ph);
    gx += c * dx;
    gz += c * dz;
  }
  return [gx, gz];
}

const f = (n: number) => n.toFixed(5);

export const WAVES_GLSL = /* glsl */ `
float waveH(vec2 p, float t) {
  return ${WAVES.map(([dx, dz, a, len, w, ph]) => `${f(a)} * sin(dot(p, vec2(${f(dx)}, ${f(dz)})) * ${f((Math.PI * 2) / len)} + t * ${f(w)} + ${f(ph)})`).join("\n    + ")};
}
vec2 waveG(vec2 p, float t) {
  return ${WAVES.map(([dx, dz, a, len, w, ph]) => `vec2(${f(dx)}, ${f(dz)}) * ${f((a * Math.PI * 2) / len)} * cos(dot(p, vec2(${f(dx)}, ${f(dz)})) * ${f((Math.PI * 2) / len)} + t * ${f(w)} + ${f(ph)})`).join("\n    + ")};
}
`;
