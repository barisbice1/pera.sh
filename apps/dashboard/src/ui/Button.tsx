import type { ButtonHTMLAttributes, ReactNode } from "react";

import { cn } from "@/lib/utils";

type Look = "solid" | "line" | "quiet" | "stop";

export const buttonClass = (look: Look = "solid", className?: string) =>
  cn(
    "inline-flex h-11 select-none items-center justify-center gap-2 rounded-[11px] px-5 text-[15px] font-[620] whitespace-nowrap transition-[background-color,color,border-color,transform] duration-200 active:translate-y-px disabled:pointer-events-none disabled:opacity-50",
    look === "solid" && "bg-action text-on-action hover:bg-action-hover",
    look === "line" && "border border-line-strong text-ink hover:border-ink",
    look === "quiet" && "text-ink-2 hover:bg-ink/6 hover:text-ink",
    look === "stop" && "bg-stop text-on-stop hover:brightness-110",
    className,
  );

export function Button({ look = "solid", className, children, ...rest }: ButtonHTMLAttributes<HTMLButtonElement> & { look?: Look; children: ReactNode }) {
  return (
    <button type="button" className={buttonClass(look, className)} {...rest}>
      {children}
    </button>
  );
}
