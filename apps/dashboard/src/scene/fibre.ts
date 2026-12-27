// The grain of paper: a small tiling picture of tangled fibres, drawn once and shared.
import * as THREE from "three";

const SIZE = 256;
let tex: THREE.CanvasTexture | null = null;

export function paperFibre(): THREE.Texture {
  if (tex) return tex;
  let s = 71;
  const rand = () => {
    s = (Math.imul(s, 1103515245) + 12345) & 0x7fffffff;
    return s / 0x7fffffff;
  };
  const c = document.createElement("canvas");
  c.width = c.height = SIZE;
  const g = c.getContext("2d")!;
  g.fillStyle = "#808080";
  g.fillRect(0, 0, SIZE, SIZE);
  // clouds first: where the pulp lay thicker
  for (let i = 0; i < 46; i++) {
    const x = rand() * SIZE;
    const y = rand() * SIZE;
    const r = 18 + rand() * 44;
    const tone = rand() > 0.5 ? "255,255,255" : "0,0,0";
    for (const ox of [-SIZE, 0, SIZE])
      for (const oy of [-SIZE, 0, SIZE]) {
        const d = g.createRadialGradient(x + ox, y + oy, 0, x + ox, y + oy, r);
        d.addColorStop(0, `rgba(${tone},.09)`);
        d.addColorStop(1, `rgba(${tone},0)`);
        g.fillStyle = d;
        g.fillRect(x + ox - r, y + oy - r, r * 2, r * 2);
      }
  }
  g.lineCap = "round";
  for (let i = 0; i < 1500; i++) {
    const x = rand() * SIZE;
    const y = rand() * SIZE;
    const a = rand() * Math.PI * 2;
    const l = 5 + rand() * 17;
    const b = (rand() - 0.5) * 9;
    g.strokeStyle = `rgba(${rand() > 0.46 ? "255,255,255" : "0,0,0"},${0.07 + rand() * 0.17})`;
    g.lineWidth = 0.5 + rand() * 0.9;
    const dx = Math.cos(a) * l;
    const dy = Math.sin(a) * l;
    for (const ox of x < 24 ? [0, SIZE] : x > SIZE - 24 ? [0, -SIZE] : [0])
      for (const oy of y < 24 ? [0, SIZE] : y > SIZE - 24 ? [0, -SIZE] : [0]) {
        g.beginPath();
        g.moveTo(x + ox, y + oy);
        g.quadraticCurveTo(x + ox + dx / 2 - (dy / l) * b, y + oy + dy / 2 + (dx / l) * b, x + ox + dx, y + oy + dy);
        g.stroke();
      }
  }
  tex = new THREE.CanvasTexture(c);
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.anisotropy = 4;
  return tex;
}
