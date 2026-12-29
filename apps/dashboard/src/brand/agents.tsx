// The marks of the assistants pera can tell apart, drawn in one ink: on the page as an svg and
// on a paper boat as part of its print. Shapes from LobeHub Icons (MIT); the marks belong to
// their owners and only say who is asking.
import type { CSSProperties } from "react";

import claude from "@/assets/agents/claude.svg?raw";
import codex from "@/assets/agents/codex.svg?raw";
import grok from "@/assets/agents/grok.svg?raw";
import hermes from "@/assets/agents/hermes.svg?raw";

export type AgentMark = "claude" | "codex" | "hermes" | "grok";

const outline = (svg: string) => Array.from(svg.matchAll(/ d="([^"]+)"/g), (m) => m[1]!).join(" ");
const SHAPES: Record<AgentMark, string> = { claude: outline(claude), codex: outline(codex), hermes: outline(hermes), grok: outline(grok) };

/** The mark for an assistant's name, if it is one we know. */
export function markOf(name: string | undefined): AgentMark | null {
  if (!name) return null;
  if (/claude/i.test(name)) return "claude";
  if (/hermes/i.test(name)) return "hermes";
  if (/grok/i.test(name)) return "grok";
  return /codex|chatgpt|openai/i.test(name) ? "codex" : null;
}

/** Draw a mark into a canvas, centred on a point. */
export function stampMark(g: CanvasRenderingContext2D, mark: AgentMark, x: number, y: number, size: number) {
  g.save();
  g.translate(x - size / 2, y - size / 2);
  g.scale(size / 24, size / 24);
  g.fill(new Path2D(SHAPES[mark]), "evenodd");
  g.restore();
}

export function AgentLogo({ name, className, style }: { name: string | undefined; className?: string; style?: CSSProperties }) {
  const mark = markOf(name);
  if (!mark) return null;
  return (
    <svg viewBox="0 0 24 24" fill="currentColor" fillRule="evenodd" className={className} style={style} aria-hidden>
      <path d={SHAPES[mark]} />
    </svg>
  );
}
