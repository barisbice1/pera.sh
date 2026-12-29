// Your signature, as something you can see: the coin that moves, stamped on the paper in ink. The
// plate is drawn once for each coin and printed the way a rubber stamp prints: more ink along the
// edges, less where the hand pressed less, and specks the ink never reached.
import { motion, useReducedMotion } from "motion/react";
import { useLayoutEffect, useRef } from "react";

import { cn } from "@/lib/utils";

import { stampCoin, type CoinCode } from "./coins";

const SIZE = 360;
const MID = SIZE / 2;
/** What no coin moves for is stamped by pera itself. */
type Plate = CoinCode | "pera";
const INK: Record<Plate, [number, number, number]> = { USDC: [14, 72, 196], XLM: [26, 38, 45], pera: [4, 96, 106] };

/** Words along a circle, read from outside at the top and from inside at the bottom. */
function around(g: CanvasRenderingContext2D, text: string, r: number, top: boolean) {
  const wide = Array.from(text, (ch) => g.measureText(ch).width + 2.6);
  let a = -wide.reduce((x, y) => x + y, 0) / 2;
  Array.from(text).forEach((ch, i) => {
    const t = (a + wide[i]! / 2) / r;
    a += wide[i]!;
    g.save();
    g.translate(MID, MID);
    g.rotate(top ? t : -t);
    g.translate(0, top ? -r : r);
    g.fillText(ch, 0, 0);
    g.restore();
  });
}

/** What stands up on the rubber: 1 where it takes ink. */
function cut(plate: Plate): Float32Array {
  const c = document.createElement("canvas");
  c.width = c.height = SIZE;
  const g = c.getContext("2d", { willReadFrequently: true })!;
  const ring = (r: number, w: number) => {
    g.lineWidth = w;
    g.beginPath();
    g.arc(MID, MID, r, 0, Math.PI * 2);
    g.stroke();
  };
  g.fillStyle = g.strokeStyle = "#fff";
  ring(168, 9);
  ring(156, 2.6);
  g.textAlign = "center";
  g.textBaseline = "middle";
  g.font = "760 34px 'Mona Sans Variable', sans-serif";
  around(g, "Signed by you", 131, true);
  around(g, "pera", 131, false);
  for (const s of [-1, 1]) {
    g.beginPath();
    g.arc(MID + s * 129, MID + 22, 5, 0, Math.PI * 2);
    g.fill();
  }
  g.beginPath();
  g.arc(MID, MID, 103, 0, Math.PI * 2);
  g.fill();
  g.globalCompositeOperation = "destination-out";
  if (plate !== "pera") stampCoin(g, plate, MID, MID, plate === "XLM" ? 222 : 200);
  else {
    // one link of the chain, with the next one through it
    g.translate(MID, MID);
    g.scale(3.9, 3.9);
    g.translate(-22.5, -14);
    g.lineWidth = 5;
    g.lineCap = "round";
    for (const d of ["M24.5 24.5H14A10.5 10.5 0 0 1 14 3.5h9a10.5 10.5 0 0 1 10 7.3", "M33 17.2a10.5 10.5 0 0 1-3 4.6", "M19 14h22"]) g.stroke(new Path2D(d));
  }
  const px = g.getImageData(0, 0, SIZE, SIZE).data;
  return Float32Array.from({ length: SIZE * SIZE }, (_, i) => px[i * 4 + 3]! / 255);
}

const lattice = Float32Array.from({ length: 4096 }, (_, i) => {
  const v = Math.sin(i * 127.1 + 11.7) * 43758.5453;
  return v - Math.floor(v);
});
/** Smooth noise from 0 to 1 with features as wide as the step between whole numbers. */
function noise(x: number, y: number): number {
  const xi = Math.floor(x);
  const yi = Math.floor(y);
  const u = (x - xi) ** 2 * (3 - 2 * (x - xi));
  const v = (y - yi) ** 2 * (3 - 2 * (y - yi));
  const at = (i: number, j: number) => lattice[(i * 73 + j * 1031) & 4095]!;
  return (at(xi, yi) * (1 - u) + at(xi + 1, yi) * u) * (1 - v) + (at(xi, yi + 1) * (1 - u) + at(xi + 1, yi + 1) * u) * v;
}
const step = (a: number, b: number, x: number) => {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};

/** The mean over a square around every point, to know how near an edge is. */
function spread(m: Float32Array, r: number): Float32Array {
  let from = m;
  for (const [along, across] of [[1, SIZE], [SIZE, 1]] as const) {
    const to = new Float32Array(m.length);
    for (let j = 0; j < SIZE; j++) {
      let sum = 0;
      for (let i = -r; i < SIZE; i++) {
        if (i + r < SIZE) sum += from[j * across + (i + r) * along]!;
        if (i - r - 1 >= 0) sum -= from[j * across + (i - r - 1) * along]!;
        if (i >= 0) to[j * across + i * along] = sum / (2 * r + 1);
      }
    }
    from = to;
  }
  return from;
}

const printed = new Map<Plate, HTMLCanvasElement>();

function print(plate: Plate): HTMLCanvasElement {
  const known = printed.get(plate);
  if (known) return known;
  const m = cut(plate);
  const near = spread(m, 4);
  const c = document.createElement("canvas");
  c.width = c.height = SIZE;
  const g = c.getContext("2d")!;
  const out = g.createImageData(SIZE, SIZE);
  const ink = INK[plate];
  for (let y = 3; y < SIZE - 3; y++)
    for (let x = 3; x < SIZE - 3; x++) {
      const i = y * SIZE + x;
      if (near[i]! < 0.01) continue;
      // the ink creeps along the fibres, so no edge is quite where the rubber was
      const fx = x + (noise(x / 5, y / 5) - 0.5) * 3.2;
      const fy = y + (noise(x / 5 + 40, y / 5 + 17) - 0.5) * 3.2;
      const x0 = Math.floor(fx);
      const y0 = Math.floor(fy);
      const j = y0 * SIZE + x0;
      const u = fx - x0;
      const v = fy - y0;
      const on = (m[j]! * (1 - u) + m[j + 1]! * u) * (1 - v) + (m[j + SIZE]! * (1 - u) + m[j + SIZE + 1]! * u) * v;
      if (on < 0.02) continue;
      // the hand leaned to the upper left
      const lean = step(1.5, 0.25, (x * 0.62 + y * 0.78) / SIZE + (noise(x / 70, y / 70) - 0.5) * 0.7);
      const grain = noise(x / 2.1, y / 2.1) * 0.5 + noise(x / 6.5 + 9, y / 6.5) * 0.32 + noise(x / 23, y / 23 + 5) * 0.18;
      const dry = step(0.56 + lean * 0.16, 0.7 + lean * 0.16, grain);
      const edge = on * (1 - near[i]!);
      const wet = 0.8 + 0.16 * lean + 0.14 * (noise(x / 17 + 3, y / 17) - 0.5) + edge * 0.5;
      for (let k = 0; k < 3; k++) out.data[i * 4 + k] = ink[k]! * (1 - 0.32 * Math.min(1, edge * 1.6));
      out.data[i * 4 + 3] = 255 * Math.min(1, on * wet) * (1 - dry * 0.86);
    }
  g.putImageData(out, 0, 0);
  printed.set(plate, c);
  return c;
}

/** The print itself, for a place that moves it on its own. Ink lets through what is under it. */
export function StampInk({ coin, className }: { coin?: CoinCode | null; className?: string }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useLayoutEffect(() => {
    const g = ref.current?.getContext("2d");
    if (!g) return;
    g.clearRect(0, 0, SIZE, SIZE);
    g.drawImage(print(coin ?? "pera"), 0, 0);
  }, [coin]);
  return <canvas ref={ref} width={SIZE} height={SIZE} role="img" aria-label="Signed by you" className={cn("block aspect-square", className)} />;
}

/** Comes down on the paper wet and dries, unless it has been there for a while. */
export function Stamp({ coin, fresh = true, delay = 0, className }: { coin?: CoinCode | null; fresh?: boolean; delay?: number; className?: string }) {
  const still = useReducedMotion();
  return (
    <motion.span
      className={cn("pointer-events-none block mix-blend-multiply", className)}
      initial={fresh ? { opacity: 0, scale: still ? 1 : 1.5, rotate: still ? -12 : -19 } : false}
      animate={{ opacity: fresh ? [0, 1, 1, 0.94] : 0.94, scale: 1, rotate: -12 }}
      transition={{ delay, duration: 0.2, ease: [0.6, 0, 0.9, 0.4], opacity: { delay, duration: 1.4, times: [0, 0.08, 0.3, 1] } }}
    >
      <StampInk coin={coin} className="w-full" />
    </motion.span>
  );
}
