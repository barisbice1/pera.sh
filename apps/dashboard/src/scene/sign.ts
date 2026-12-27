// Words that live in the scene: drawn once to a texture, then either standing in the haze
// or lying under the water.
import * as THREE from "three";

export interface Lettering {
  texture: THREE.CanvasTexture;
  /** width / height of the drawn block */
  ratio: number;
}

const FACE = "'Pera Display'";

/** Lines of big type, cropped tight, white on transparent. Call after the font has loaded. */
export function letter(lines: string[], weight = 760, width = 3072): Lettering {
  const c = document.createElement("canvas");
  let g = c.getContext("2d")!;
  const font = (px: number) => `${weight} ${px}px ${FACE}, sans-serif`;
  g.font = font(200);
  const boxes = lines.map((l) => g.measureText(l));
  const widest = Math.max(...boxes.map((b) => b.actualBoundingBoxLeft + b.actualBoundingBoxRight));
  const pad = Math.round(width * 0.018);
  const px = (200 * (width - pad * 2)) / widest;
  const k = px / 200;
  const up = Math.max(...boxes.map((b) => b.actualBoundingBoxAscent)) * k;
  const down = Math.max(...boxes.map((b) => b.actualBoundingBoxDescent)) * k;
  const lead = px * 0.92;
  c.width = width;
  c.height = Math.ceil(up + down + lead * (lines.length - 1) + pad * 2);
  g = c.getContext("2d")!;
  g.font = font(px);
  g.fillStyle = "#ffffff";
  g.textAlign = "center";
  lines.forEach((l, i) => g.fillText(l, width / 2, pad + up + lead * i));
  const texture = new THREE.CanvasTexture(c);
  texture.anisotropy = 16;
  texture.generateMipmaps = true;
  texture.minFilter = THREE.LinearMipmapLinearFilter;
  return { texture, ratio: c.width / c.height };
}

export function loadDisplayFont() {
  return Promise.race([document.fonts.load(`760 100px ${FACE}`, "Nothing passes without you."), new Promise((r) => setTimeout(r, 2500))]);
}
