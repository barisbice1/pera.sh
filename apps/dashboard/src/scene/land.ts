// Istanbul in cut paper: the real coast and the real hills around the Golden Horn, stacked
// sheet on sheet. The chain hangs where the historic one did, from Galata to the old city.
// Coastline: OpenStreetMap contributors. Heights: Terrain Tiles (Mapzen, AWS Open Data).
import * as THREE from "three";

import data from "@/assets/land.json";

export const SHEET = 1.15;

const day = ["#c3cfcf", "#cdd8d7", "#d8e0df", "#e2e8e7", "#ecf0ef", "#f6f8f7"];
const night = ["#175059", "#1b5a64", "#20656f", "#26717b", "#2e7f89", "#388d97"];

export class Land {
  readonly group = new THREE.Group();
  private mats: THREE.MeshStandardMaterial[] = [];
  private a = day.map((c) => new THREE.Color(c));
  private b = night.map((c) => new THREE.Color(c));

  constructor() {
    data.layers.forEach((layer, k) => {
      const shapes = layer.map((poly) => {
        const ring = (r: number[]) => {
          const pts: THREE.Vector2[] = [];
          // the shape is drawn in x/y and then laid down, so z flips sign
          for (let i = 0; i < r.length; i += 2) pts.push(new THREE.Vector2(r[i]! / 10, -r[i + 1]! / 10));
          return pts;
        };
        const s = new THREE.Shape(ring(poly[0]!));
        for (const h of poly.slice(1)) s.holes.push(new THREE.Path(ring(h)));
        return s;
      });
      const depth = k === 0 ? 2 : SHEET;
      const geo = new THREE.ExtrudeGeometry(shapes, { depth, bevelEnabled: false, curveSegments: 1 });
      geo.rotateX(-Math.PI / 2);
      const mat = new THREE.MeshStandardMaterial({ color: day[k]!, roughness: 0.95, metalness: 0, envMapIntensity: 0.28 });
      const mesh = new THREE.Mesh(geo, mat);
      mesh.position.y = k === 0 ? -1.2 : 0.8 + (k - 1) * SHEET;
      mesh.castShadow = mesh.receiveShadow = true;
      this.mats.push(mat);
      this.group.add(mesh);
    });
    this.group.add(this.tower());
    this.group.visible = false;
  }

  /** Galata Tower, folded from the same paper. */
  private tower() {
    const g = new THREE.Group();
    const mat = new THREE.MeshStandardMaterial({ color: "#ffffff", roughness: 0.9, flatShading: true, envMapIntensity: 0.5 });
    const cap = new THREE.MeshStandardMaterial({ color: "#0b6b75", roughness: 0.8, flatShading: true, envMapIntensity: 0.6 });
    const add = (geo: THREE.BufferGeometry, y: number, m: THREE.Material) => {
      const o = new THREE.Mesh(geo, m);
      o.position.y = y;
      o.castShadow = o.receiveShadow = true;
      g.add(o);
    };
    add(new THREE.CylinderGeometry(1.15, 1.3, 4.6, 12), 2.3, mat);
    add(new THREE.CylinderGeometry(1.42, 1.42, 0.55, 12), 4.85, mat);
    add(new THREE.ConeGeometry(1.35, 2.7, 12), 6.45, cap);
    g.scale.setScalar(1.5);
    g.position.set(-36.5, 0.8 + SHEET * 2, 16.6);
    this.mats.push(mat);
    return g;
  }

  setNight(n: number) {
    this.mats.forEach((m, i) => m.color.copy(this.a[Math.min(i, 5)]!).lerp(this.b[Math.min(i, 5)]!, n));
  }
}
