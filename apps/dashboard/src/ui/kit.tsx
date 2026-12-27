// The few shapes the dashboard is made of. Dialog, Slider and Switch come from Obsidian UI
// (obsidianui.dev), on Radix, redrawn in pera's colours.
import { Check, Copy as CopyIcon, X } from "@phosphor-icons/react";
import * as DialogPrimitive from "@radix-ui/react-dialog";
import * as SliderPrimitive from "@radix-ui/react-slider";
import * as SwitchPrimitive from "@radix-ui/react-switch";
import { useState, type ComponentProps, type ReactNode } from "react";

import { cn } from "@/lib/utils";

export function PageHead({ title, lead, children }: { title: string; lead?: ReactNode; children?: ReactNode }) {
  return (
    <header className="mt-2 mb-8 flex flex-wrap items-end justify-between gap-x-8 gap-y-4 lg:mt-3 lg:mb-10">
      <div>
        <h1 className="font-display text-[clamp(30px,3.4vw,44px)] leading-[1.02] font-[740] tracking-[-0.03em]">{title}</h1>
        {lead && <p className="mt-2.5 max-w-[38em] text-[16.5px] leading-[1.5] text-pretty text-ink-2">{lead}</p>}
      </div>
      {children}
    </header>
  );
}

export function Section({ title, note, action, children, className }: { title: string; note?: ReactNode; action?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <section className={className}>
      <div className="mb-3 flex items-baseline justify-between gap-4">
        <h2 className="text-[19px] font-[680] tracking-[-0.01em]">{title}</h2>
        {action}
      </div>
      {note && <p className="-mt-1.5 mb-4 max-w-[44em] text-[15px] leading-[1.5] text-pretty text-ink-2">{note}</p>}
      {children}
    </section>
  );
}

export const Notice = ({ children, className }: { children: ReactNode; className?: string }) => (
  <p role="alert" className={cn("text-[15px] leading-snug font-[560] text-stop", className)}>
    {children}
  </p>
);

export const Skeleton = ({ className }: { className?: string }) => <div className={cn("animate-pulse rounded-[8px] bg-line/60", className)} />;

export function Input({ className, ...p }: ComponentProps<"input">) {
  return <input {...p} className={cn("h-11 w-full min-w-0 rounded-[10px] border border-line-strong bg-surface px-3.5 text-[16px] text-ink transition-colors outline-none placeholder:text-ink-3 focus:border-turquoise focus-visible:outline-2 focus-visible:outline-offset-0", className)} />;
}

export function Copy({ text, label = "Copy", className }: { text: string; label?: string; className?: string }) {
  const [done, setDone] = useState(false);
  return (
    <button
      type="button"
      onClick={() => {
        void navigator.clipboard.writeText(text).then(() => {
          setDone(true);
          window.setTimeout(() => setDone(false), 1600);
        });
      }}
      className={cn("inline-flex h-9 items-center gap-2 rounded-[9px] px-3 text-[14px] font-[620] text-ink-2 transition-colors hover:bg-ink/8 hover:text-ink", className)}
    >
      {done ? <Check weight="bold" className="size-4" /> : <CopyIcon className="size-4" />}
      <span aria-live="polite">{done ? "Copied" : label}</span>
    </button>
  );
}

export function Switch({ className, ...props }: ComponentProps<typeof SwitchPrimitive.Root>) {
  return (
    <SwitchPrimitive.Root {...props} className={cn("inline-flex h-7 w-12 shrink-0 items-center rounded-full bg-line-strong p-[3px] transition-colors data-[state=checked]:bg-action disabled:opacity-50", className)}>
      <SwitchPrimitive.Thumb className="block size-[22px] rounded-full bg-white shadow-sm transition-transform duration-200 ease-out-soft data-[state=checked]:translate-x-5 dark:data-[state=checked]:bg-[#04191d]" />
    </SwitchPrimitive.Root>
  );
}

export function Slider({ className, ...props }: ComponentProps<typeof SliderPrimitive.Root>) {
  return (
    <SliderPrimitive.Root {...props} className={cn("relative flex h-7 w-full touch-none items-center select-none", className)}>
      <SliderPrimitive.Track className="relative h-2 w-full grow overflow-hidden rounded-full bg-line">
        <SliderPrimitive.Range className="absolute h-full bg-action" />
      </SliderPrimitive.Track>
      <SliderPrimitive.Thumb aria-label={props["aria-label"]} className="block size-7 rounded-full border-[3px] border-action bg-surface shadow-sm transition-transform hover:scale-105 active:scale-95" />
    </SliderPrimitive.Root>
  );
}

export function Dialog({ open, onOpenChange, title, lead, children, className }: { open: boolean; onOpenChange: (o: boolean) => void; title: string; lead?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <DialogPrimitive.Root open={open} onOpenChange={onOpenChange}>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay className="dialog-veil fixed inset-0 z-40 bg-[#021014]/55" />
        <DialogPrimitive.Content aria-describedby={undefined} className={cn("dialog-body fixed top-1/2 left-1/2 z-50 max-h-[calc(100svh-24px)] w-[calc(100vw-24px)] max-w-[560px] -translate-x-1/2 -translate-y-1/2 overflow-y-auto rounded-[18px] bg-bg p-6 text-ink shadow-2xl sm:p-8", className)}>
          <DialogPrimitive.Title className="pr-10 font-display text-[26px] leading-[1.08] font-[740] tracking-[-0.025em]">{title}</DialogPrimitive.Title>
          {lead && <p className="mt-2 text-[16px] leading-[1.5] text-pretty text-ink-2">{lead}</p>}
          <div className="mt-6">{children}</div>
          <DialogPrimitive.Close aria-label="Close" className="absolute top-5 right-5 grid size-10 place-items-center rounded-[10px] text-ink-2 transition-colors hover:bg-ink/8 hover:text-ink">
            <X className="size-5" />
          </DialogPrimitive.Close>
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}
