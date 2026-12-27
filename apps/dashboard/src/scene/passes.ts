// The chain and the boats are drawn up to four times a frame: for the eye, for the mirror
// in the water, for what shows through it, and for their shadow. This teaches a standard
// material which part of itself belongs to which pass.
import * as THREE from "three";

import { palette } from "./palette";

export const PASS = { main: 0, reflect: 1, refract: 2 } as const;
export const passUniforms = { uPass: { value: 0 }, uUnder: { value: palette.deep }, uUnderNear: { value: palette.shallow } };

export function withPasses<T extends THREE.Material>(mat: T, instanced: boolean): T {
  mat.onBeforeCompile = (shader) => {
    shader.uniforms.uPass = passUniforms.uPass;
    shader.uniforms.uUnder = passUniforms.uUnder;
    shader.uniforms.uUnderNear = passUniforms.uUnderNear;
    shader.vertexShader = shader.vertexShader
      .replace("#include <common>", "#include <common>\nvarying vec3 vWp;")
      .replace("#include <project_vertex>", `#include <project_vertex>\nvWp = (modelMatrix * ${instanced ? "instanceMatrix * " : ""}vec4(transformed, 1.0)).xyz;`);
    shader.fragmentShader = shader.fragmentShader
      .replace("#include <common>", "#include <common>\nvarying vec3 vWp;\nuniform int uPass;\nuniform vec3 uUnder, uUnderNear;")
      .replace("#include <clipping_planes_fragment>", "#include <clipping_planes_fragment>\nif (uPass == 1 && vWp.y < -0.04) discard;\nif (uPass == 2 && vWp.y > 0.12) discard;")
      .replace(
        "#include <dithering_fragment>",
        `#include <dithering_fragment>
if (uPass == 2) {
  float d = max(-vWp.y, 0.0);
  gl_FragColor.rgb = mix(gl_FragColor.rgb * mix(vec3(1.0), uUnderNear, 0.45), mix(uUnderNear, uUnder, 0.45), 1.0 - exp(-d * 0.85));
  gl_FragColor.a *= exp(-max(d - 0.6, 0.0) * 0.55);
}`,
      );
  };
  mat.customProgramCacheKey = () => `passes-${instanced}`;
  return mat;
}
