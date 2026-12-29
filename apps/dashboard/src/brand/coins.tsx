// The marks of what moves: a coin for each asset pera knows, and what a request is about drawn
// from them. USDC and Base from web3icons (MIT). The marks belong to their owners.
import { TOOL_ICON } from "@/app/tools";
import type { Tool } from "@/lib/api";
import { assetCode } from "@/lib/format";
import { cn } from "@/lib/utils";

const XLM =
  "M12.283 1.851A10.154 10.154 0 001.846 12.002c0 .259.01.516.03.773A1.847 1.847 0 01.872 14.56L0 15.005v2.074l2.568-1.309.832-.424.82-.417 14.71-7.496 1.653-.842L24 4.85V2.776l-3.387 1.728-2.89 1.473-13.955 7.108a8.376 8.376 0 01-.07-1.086 8.313 8.313 0 0112.366-7.247l1.654-.843.247-.126a10.154 10.154 0 00-5.682-1.932zM24 6.925L5.055 16.571l-1.653.844L0 19.15v2.072L3.378 19.5l2.89-1.473 13.97-7.117a8.474 8.474 0 01.07 1.092A8.313 8.313 0 017.93 19.248l-.101.054-1.793.914a10.154 10.154 0 0016.119-8.214c0-.26-.01-.522-.03-.78a1.848 1.848 0 011.003-1.785L24 8.992z";

const USDC =
  "M13.62 5.45v1.159a5.64 5.64 0 0 1 4.005 5.394 5.64 5.64 0 0 1-4.005 5.394v1.16a6.74 6.74 0 0 0 5.13-6.554 6.74 6.74 0 0 0-5.13-6.553m-7.245 6.553a5.64 5.64 0 0 1 4.005-5.394V5.45a6.74 6.74 0 0 0-5.13 6.553 6.74 6.74 0 0 0 5.13 6.553v-1.159a5.63 5.63 0 0 1-4.005-5.394zM14.419 13.258c0-2.301-3.606-1.356-3.606-2.627 0-.456.366-.748 1.063-.748.833 0 1.12.405 1.21.95h1.147c-.102-1.024-.69-1.67-1.67-1.863v-.904h-1.125v.872c-1.075.137-1.75.762-1.75 1.693 0 2.312 3.611 1.445 3.611 2.694 0 .472-.455.787-1.226.787-1.007 0-1.339-.444-1.462-1.057H9.49c.073 1.122.764 1.823 1.947 1.999v.886h1.125v-.875c1.153-.149 1.856-.82 1.856-1.807z";

export type CoinCode = "USDC" | "XLM";

/** Draw what is on the face of a coin into a canvas, centred on a point; size is that of the coin. */
export function stampCoin(g: CanvasRenderingContext2D, code: CoinCode, x: number, y: number, size: number) {
  g.save();
  g.translate(x, y);
  if (code === "XLM") {
    g.scale((size / 24) * 0.64, (size / 24) * 0.64);
    g.translate(-12, -11.54);
    g.fill(new Path2D(XLM));
  } else {
    g.scale(size / 18, size / 18);
    g.translate(-12, -12);
    g.fill(new Path2D(USDC));
  }
  g.restore();
}

export function Coin({ code, className }: { code: CoinCode; className?: string }) {
  if (code === "XLM")
    return (
      // dark by day and light by night, like the writing around it
      <svg viewBox="0 0 24 24" className={className} aria-hidden>
        <circle cx="12" cy="12" r="12" className="fill-[#0b1f23] dark:fill-[#eef9f9]" />
        <path d={XLM} transform="translate(12 12) scale(.64) translate(-12 -11.54)" className="fill-white dark:fill-[#0b1f23]" />
      </svg>
    );
  return (
    <svg viewBox="3 3 18 18" className={className} aria-hidden>
      <path fill="#0B53BF" d="M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18" />
      <path fill="#fff" d={USDC} />
    </svg>
  );
}

/** The money a request moves: what leaves and, if it is another coin, what comes back. Null when it moves none. */
export function moneyIn(tool: Tool, outflows: Record<string, string> = {}): { out: CoinCode; back?: CoinCode } | null {
  const usdc = Object.keys(outflows).some((a) => assetCode(a) === "USDC");
  // the fee leaves in XLM too, so XLM is what is sold only when nothing else is
  if (tool === "swap") return usdc ? { out: "USDC", back: "XLM" } : { out: "XLM", back: "USDC" };
  return tool === "pay" || tool === "bridge" || usdc ? { out: "USDC" } : null;
}

/**
 * What a request moves, as a mark 40 px wide. A payment is its coin, a bridge is its coin with
 * Base at its side, a swap is both coins, the one that leaves on top. A contract call or a
 * signature has no coin of its own, unless a coin other than the network's fee leaves with it.
 */
export function RequestMark({ tool, outflows = {}, paper, className }: { tool: Tool; outflows?: Record<string, string>; paper?: boolean; className?: string }) {
  const money = moneyIn(tool, outflows);
  const ring = paper ? "ring-paper" : "ring-surface";
  const box = cn("relative block size-10 shrink-0", className);
  if (money?.back)
    return (
      <span aria-hidden className={box}>
        <Coin code={money.back} className="absolute right-0 bottom-0 size-[66%]" />
        <Coin code={money.out} className={cn("absolute top-0 left-0 size-[66%] rounded-full ring-2", ring)} />
      </span>
    );
  if (tool === "bridge")
    return (
      <span aria-hidden className={box}>
        <Coin code="USDC" className="size-full" />
        <span className={cn("absolute -right-0.5 -bottom-0.5 size-[38%] rounded-[4px] bg-[#0000ff] ring-2", ring)} />
      </span>
    );
  if (money)
    return (
      <span aria-hidden className={box}>
        <Coin code={money.out} className="size-full" />
      </span>
    );
  const I = TOOL_ICON[tool];
  return (
    <span aria-hidden className={cn("grid size-10 shrink-0 place-items-center rounded-[11px]", paper ? "bg-[#0a6670]/10 text-[#0a6670]" : "bg-aqua/28 text-action dark:bg-aqua/12", className)}>
      <I className="size-[55%]" />
    </span>
  );
}
