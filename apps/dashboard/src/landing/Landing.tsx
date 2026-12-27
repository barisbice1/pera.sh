import { ArrowDown } from "@phosphor-icons/react";
import Lenis from "lenis";
import { AnimatePresence, motion, useScroll, useTransform, type MotionValue } from "motion/react";
import { useEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { Link, useNavigate } from "react-router-dom";

import { Logo } from "@/brand/Logo";
import { useTheme } from "@/lib/theme";
import { cn } from "@/lib/utils";
import { loadDisplayFont } from "@/scene/sign";
import { Stage } from "@/scene/stage";
import { Button, buttonClass } from "@/ui/Button";
import { ThemeToggle } from "@/ui/ThemeToggle";

import { LINES, NEVER, REPO_URL, REPORT_URL, REQUESTS, TOOLS } from "./copy";
import { ACTS, Story } from "./story";
import { ui, useUi } from "./ui";

/** How tall each act is, in screens. */
const TALL: Record<(typeof ACTS)[number], number> = { hero: 1.5, read: 4.4, tools: 5, tide: 3.8, never: 4.4, horn: 3.4, begin: 2 };

export function Landing() {
  const canvas = useRef<HTMLCanvasElement>(null);
  const refs = useRef<Array<HTMLElement | null>>([]);
  const card = useRef<HTMLDivElement>(null);
  const labels = useRef<HTMLDivElement>(null);
  const story = useRef<Story | null>(null);
  const lenis = useRef<Lenis | null>(null);
  const [flat, setFlat] = useState(false);
  const { theme } = useTheme();
  const dusk = useUi((s) => s.dusk);
  const ready = useUi((s) => s.ready);
  const go = useNavigate();
  const [leaving, setLeaving] = useState(false);

  useEffect(() => {
    const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
    let stage: Stage | null = null;
    let dead = false;
    const off: Array<() => void> = [];

    if (!reduced) {
      const l = new Lenis({ lerp: 0.1, wheelMultiplier: 0.9 });
      lenis.current = l;
      let id = 0;
      const raf = (t: number) => {
        l.raf(t);
        id = requestAnimationFrame(raf);
      };
      id = requestAnimationFrame(raf);
      off.push(() => {
        cancelAnimationFrame(id);
        l.destroy();
        lenis.current = null;
      });
    }

    void loadDisplayFont().then(() => {
      if (dead || !canvas.current) return;
      try {
        stage = new Stage(canvas.current, { dense: window.innerWidth > 700, night: document.documentElement.classList.contains("dark") });
      } catch {
        setFlat(true);
        return;
      }
      const s = new Story(stage, reduced);
      story.current = s;
      s.baseNight = document.documentElement.classList.contains("dark") ? 1 : 0;
      const layout = () => {
        stage?.resize(window.innerWidth, window.innerHeight);
        s.measure(refs.current);
      };
      layout();
      s.jump();
      s.onCard = (r) => {
        const el = card.current;
        if (!el) return;
        el.style.visibility = r.o < 0.004 ? "hidden" : "visible";
        if (r.o < 0.004) return;
        el.style.opacity = String(r.o);
        el.style.width = `${r.w}px`;
        el.style.height = `${r.h}px`;
        el.style.transform = `translate3d(${r.x}px,${r.y}px,0)`;
      };
      s.onHorn = (p, o) => {
        const el = labels.current;
        if (!el) return;
        el.style.visibility = o < 0.004 ? "hidden" : "visible";
        if (o < 0.004) return;
        el.style.opacity = String(o);
        for (const c of Array.from(el.children) as HTMLElement[]) {
          const at = p[c.dataset.at!];
          if (at) c.style.transform = `translate3d(${at.x}px,${at.y}px,0)`;
        }
      };
      if (import.meta.env.DEV) Object.assign(window, { stage, story: s });
      stage.start();
      s.warm();
      const move = (e: PointerEvent) => stage?.movePointer(e.clientX, e.clientY);
      let w = window.innerWidth;
      const resize = () => {
        // a phone's address bar sliding away is not a new layout
        if (window.innerWidth === w && matchMedia("(pointer: coarse)").matches) return;
        w = window.innerWidth;
        layout();
      };
      window.addEventListener("pointermove", move, { passive: true });
      window.addEventListener("resize", resize);
      off.push(() => {
        window.removeEventListener("pointermove", move);
        window.removeEventListener("resize", resize);
      });
    });
    return () => {
      dead = true;
      off.forEach((f) => f());
      stage?.dispose();
      story.current = null;
      ui.reset();
    };
  }, []);

  useEffect(() => {
    if (story.current) story.current.baseNight = theme === "dark" ? 1 : 0;
  }, [theme]);

  const open = () => {
    if (leaving) return;
    setLeaving(true);
    story.current?.letIn();
    window.setTimeout(() => go("/home"), story.current ? 750 : 0);
  };
  const to = (act: number) => {
    const el = refs.current[act];
    if (!el) return;
    const y = el.offsetTop + el.offsetHeight * 0.26;
    if (lenis.current) lenis.current.scrollTo(y, { duration: 1.8 });
    else window.scrollTo({ top: y });
  };

  return (
    <div className={cn("relative text-ink transition-colors duration-700", dusk && "dark")}>
      <div className="fixed inset-0 bg-[linear-gradient(#def3f4,#7fc9cd)] dark:bg-[linear-gradient(#041a20,#0a4a54)]">
        <canvas ref={canvas} className={cn("block h-[100lvh] w-full transition-opacity duration-700", ready ? "opacity-100" : "opacity-0")} aria-hidden />
      </div>

      <Nav onOpen={open} to={to} />

      <main className="relative z-10">
        <Act i={0} refs={refs}>
          {() => <Hero story={story} flat={flat} onOpen={open} onMore={() => to(1)} />}
        </Act>
        <Act i={1} refs={refs}>
          {(p) => <Read p={p} card={card} />}
        </Act>
        <Act i={2} refs={refs}>
          {(p) => <Tools p={p} />}
        </Act>
        <Act i={3} refs={refs}>
          {(p) => <Tide p={p} story={story} />}
        </Act>
        <Act i={4} refs={refs}>
          {(p) => <Never p={p} />}
        </Act>
        <Act i={5} refs={refs}>
          {(p) => <Horn p={p} labels={labels} />}
        </Act>
        <Act i={6} refs={refs} last>
          {(p) => <Begin p={p} onOpen={open} />}
        </Act>
      </main>
      <div className={cn("pointer-events-none fixed inset-0 z-50 bg-bg transition-opacity duration-500", leaving ? "opacity-100 delay-200" : "opacity-0")} />
    </div>
  );
}

function Act({ i, refs, last, children }: { i: number; refs: RefObject<Array<HTMLElement | null>>; last?: boolean; children: (p: MotionValue<number>) => ReactNode }) {
  const ref = useRef<HTMLElement>(null);
  const { scrollYProgress } = useScroll({ target: ref, offset: ["start start", last ? "end end" : "end start"] });
  return (
    <section
      ref={(e) => {
        ref.current = e;
        refs.current[i] = e;
      }}
      style={{ height: `${TALL[ACTS[i]!] * 100}lvh` }}
      className="relative"
    >
      <div className="sticky top-0 h-svh overflow-clip">{children(scrollYProgress)}</div>
    </section>
  );
}

/** Fades a block in and out over a part of its act, drifting with the water as it goes. */
function Shown({ p, from, to, children, className, first }: { p: MotionValue<number>; from: number; to: number; children: ReactNode; className?: string; first?: boolean }) {
  const f = 0.055;
  const opacity = useTransform(p, first ? [0, to - f, to] : [from, from + f, to - f, to], first ? [1, 1, 0] : [0, 1, 1, 0]);
  const y = useTransform(p, [from, from + f, to - f, to], [first ? 0 : 36, 0, 0, -36]);
  const visibility = useTransform(opacity, (o) => (o < 0.01 ? "hidden" : "visible"));
  return (
    <motion.div style={{ opacity, y, visibility }} className={className}>
      {children}
    </motion.div>
  );
}

function Nav({ onOpen, to }: { onOpen: () => void; to: (act: number) => void }) {
  const items: Array<[string, number]> = [
    ["How it works", 1],
    ["What it can ask", 2],
    ["What it cannot do", 4],
    ["The name", 5],
  ];
  return (
    <header className="fixed inset-x-0 top-0 z-30 flex h-[72px] items-center gap-2 px-5 sm:px-8">
      <Link to="/" aria-label="pera, home" className="mr-auto" onClick={() => window.scrollTo({ top: 0 })}>
        <Logo />
      </Link>
      <nav className="hidden items-center gap-1 lg:flex" aria-label="On this page">
        {items.map(([label, i]) => (
          <button key={label} type="button" onClick={() => to(i)} className="rounded-[9px] px-3 py-2 text-[15px] font-[560] transition-colors hover:bg-ink/8">
            {label}
          </button>
        ))}
      </nav>
      <ThemeToggle className="ml-1" />
      <a
        href="/home"
        onClick={(e) => {
          e.preventDefault();
          onOpen();
        }}
        className={buttonClass("solid", "h-10 px-4")}
      >
        Open pera
      </a>
    </header>
  );
}

const soft = { duration: 0.5, ease: [0.22, 1, 0.36, 1] } as const;

function Hero({ story, flat, onOpen, onMore }: { story: RefObject<Story | null>; flat: boolean; onOpen: () => void; onMore: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const { scrollY } = useScroll();
  const opacity = useTransform(scrollY, (y) => 1 - Math.min(1, Math.max(0, y / (window.innerHeight * 0.42))));
  const y = useTransform(scrollY, (v) => -v * 0.35);
  const events = useTransform(opacity, (o) => (o < 0.3 ? "none" : "auto"));
  return (
    <motion.div ref={ref} style={{ opacity, y, pointerEvents: events }} className="flex h-full flex-col justify-end px-5 pb-5 sm:px-8 sm:pb-8">
      <h1 className={cn(flat ? "my-auto font-display text-[clamp(44px,9vw,140px)] leading-[0.95] font-[760] tracking-[-0.03em]" : "sr-only")}>Nothing passes without you.</h1>
      <div className="flex flex-col gap-4 md:flex-row md:items-end md:justify-between md:gap-10">
        <div className="order-2 md:order-1">
          <p className="max-w-[27em] text-[15.5px] leading-[1.4] font-[530] text-pretty sm:text-[18px] sm:leading-[1.45]">
            pera is a Stellar wallet your AI assistant can use and only you can open. It asks, you sign, and the chain comes down.
          </p>
          <div className="mt-4 hidden items-center gap-2 sm:mt-5 sm:flex">
            <Button onClick={onOpen}>Open pera</Button>
            <Button look="quiet" onClick={onMore} className="px-4 text-ink">
              See how it works <ArrowDown weight="bold" className="size-4" />
            </Button>
          </div>
        </div>
        <Slip story={story} />
      </div>
    </motion.div>
  );
}

/** The request that came with the boat. The visitor answers it, and the chain obeys. */
function Slip({ story }: { story: RefObject<Story | null> }) {
  const phase = useUi((s) => s.phase);
  const r = REQUESTS[useUi((s) => s.request)]!;
  const asking = phase === "waiting";
  const say = phase === "arriving" ? null : phase === "opening" ? "You signed. The chain is going down." : phase === "passed" ? r.done : phase === "rejected" ? "Turned back. Nothing was signed." : phase === "refused" ? r.refused : null;
  return (
    <div className="order-1 w-full md:order-2 md:w-[410px]" aria-live="polite">
      <AnimatePresence mode="popLayout" initial={false}>
        {phase !== "arriving" && (
          <motion.div key={r.title} initial={{ opacity: 0, y: 26, rotateX: -24 }} animate={{ opacity: 1, y: 0, rotateX: 0 }} exit={{ opacity: 0, y: -18 }} transition={soft} style={{ transformPerspective: 900, transformOrigin: "50% 0%" }} className="rounded-[4px] bg-paper p-4 text-paper-ink sm:p-5 shadow-[0_18px_40px_-18px_rgba(4,50,58,.55)]">
            <p className="text-[14px] font-[560] text-paper-2">{phase === "refused" ? `${r.agent} tried to` : `${r.agent} asks to`}</p>
            <p className={cn("mt-0.5 text-[22px] leading-tight font-[700] tracking-[-0.015em]", (phase === "refused" || phase === "rejected") && "line-through decoration-[1.5px]")}>
              {r.title.replace(/^./, (c) => c.toLowerCase())}
            </p>
            <AnimatePresence mode="wait" initial={false}>
              {asking ? (
                <motion.div key="ask" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} transition={{ duration: 0.18 }}>
                  <p className="mt-2 text-[15px] leading-snug text-paper-2">“{r.reason}”</p>
                  <div className="mt-4 grid grid-cols-2 gap-2">
                    <button
                      type="button"
                      onClick={() => story.current?.reject()}
                      className="h-11 rounded-[9px] border border-paper-line text-[15px] font-[620] transition-colors hover:border-paper-ink"
                    >
                      Reject
                    </button>
                    <button
                      type="button"
                      onPointerEnter={() => story.current?.lean(true)}
                      onPointerLeave={() => story.current?.lean(false)}
                      onClick={() => story.current?.approve()}
                      className="h-11 rounded-[9px] bg-[#0a6670] text-[15px] font-[620] text-white transition-colors hover:bg-[#085058]"
                    >
                      Approve
                    </button>
                  </div>
                </motion.div>
              ) : (
                <motion.p key={phase} initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0 }} transition={{ duration: 0.25 }} className="mt-2 text-[15px] leading-snug text-paper-2">
                  {say}
                </motion.p>
              )}
            </AnimatePresence>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}

function Read({ p, card }: { p: MotionValue<number>; card: RefObject<HTMLDivElement | null> }) {
  const line = useUi((s) => s.line);
  const r = REQUESTS[useUi((s) => s.request)]!;
  const row = (i: number) => cn("transition-opacity duration-500", line === i ? "opacity-100" : "opacity-40");
  return (
    <>
      <div ref={card} className="creased @container pointer-events-none invisible fixed top-0 left-0 bg-paper text-paper-ink will-change-transform" aria-hidden>
        <div className="flex h-full flex-col p-[8cqw] text-[4.1cqw] leading-[1.35]">
          <div className={row(0)}>
            <p className="font-[600]">{r.agent} asks to</p>
            <p className="mt-[1cqw] font-display text-[8.6cqw] leading-[1.02] font-[740] tracking-[-0.03em]">{r.title}</p>
          </div>
          <div className={cn("mt-[6cqw]", row(1))}>
            <p className="text-paper-2">Its reason</p>
            <p className="font-[520]">“{r.reason}”</p>
          </div>
          <dl className={cn("mt-[6cqw] border-t border-paper-line", row(2))}>
            {[
              ["Moves", r.moves],
              [r.toLabel, r.to],
              ["Network", "Stellar testnet"],
            ].map(([k, v]) => (
              <div key={k} className="flex justify-between gap-[4cqw] border-b border-paper-line py-[2.1cqw]">
                <dt className="text-paper-2">{k}</dt>
                <dd className="text-right font-[600]">{v}</dd>
              </div>
            ))}
          </dl>
          <div className={cn("mt-[5cqw]", row(3))}>
            <p className="text-paper-2">Your rule</p>
            <p className="font-[600]">{r.rule}</p>
          </div>
          <div className="mt-auto grid grid-cols-2 gap-[2.4cqw] text-[4.2cqw] font-[640]">
            <span className="grid h-[12cqw] place-items-center rounded-[2.4cqw] border border-paper-line">Reject</span>
            <span className="grid h-[12cqw] place-items-center rounded-[2.4cqw] bg-[#0a6670] text-white">Approve</span>
          </div>
        </div>
      </div>
      <Shown p={p} from={0.08} to={0.84} className="absolute inset-x-5 bottom-6 sm:inset-x-8 lg:inset-x-auto lg:top-1/2 lg:right-[5vw] lg:bottom-auto lg:w-[min(38vw,560px)] lg:-translate-y-1/2">
        <h2 className="font-display text-[clamp(27px,3.7vw,58px)] leading-[1.0] font-[740] tracking-[-0.03em] text-balance">It comes folded. You get to read it.</h2>
        <ol className="mt-4 grid lg:mt-9">
          {LINES.map((l, i) => (
            <li key={l.title} className={cn("[grid-area:1/1] transition-opacity duration-500 lg:[grid-area:auto]", line === i ? "opacity-100" : "opacity-0 lg:opacity-60")}>
              <p className="text-[18px] font-[660] lg:text-[21px]">{l.title}</p>
              <div className={cn("grid transition-[grid-template-rows] duration-500 ease-out-soft", line === i ? "grid-rows-[1fr]" : "lg:grid-rows-[0fr]")}>
                <p className="min-h-0 overflow-hidden text-[16px] leading-[1.5] font-[500] text-pretty lg:max-w-[27em] lg:text-[18px]">
                  {l.text}
                  <span className="hidden h-5 lg:block" />
                </p>
              </div>
            </li>
          ))}
        </ol>
      </Shown>
    </>
  );
}

function Tools({ p }: { p: MotionValue<number> }) {
  const i = useUi((s) => s.tool);
  return (
    <Shown p={p} from={0.03} to={0.95} className="flex h-full flex-col justify-between px-5 pt-24 pb-8 sm:px-8 sm:pb-12">
      <h2 className="max-w-[12em] font-display text-[clamp(27px,3.4vw,52px)] leading-[1.02] font-[740] tracking-[-0.03em] text-balance">Five things it can ask you for</h2>
      <div className="grid sm:max-w-[30em]">
        {TOOLS.map((t, k) => (
          <div key={t.word} aria-hidden={k !== i} className={cn("[grid-area:1/1] self-end transition-[opacity,transform] duration-500 ease-out-soft", k === i ? "opacity-100" : k < i ? "-translate-y-4 opacity-0" : "translate-y-4 opacity-0")}>
            <h3 className="sr-only">{t.word}</h3>
            <p className="text-[18px] leading-[1.45] font-[540] text-pretty sm:text-[22px]">{t.text}</p>
          </div>
        ))}
      </div>
    </Shown>
  );
}

function Tide({ p, story }: { p: MotionValue<number>; story: RefObject<Story | null> }) {
  const days = useUi((s) => s.days);
  const pulled = useUi((s) => s.pulled);
  const state = pulled ? "You pulled it up. Every boat waits for you again." : days > 0 ? "The chain is down. Boats inside your rules pass on their own." : "Time is up. The chain came back by itself.";
  return (
    <Shown p={p} from={0.05} to={0.95} className="flex h-full flex-col justify-between px-5 pt-24 pb-8 sm:px-8 sm:pb-12">
      <div className="lg:flex lg:items-start lg:justify-between lg:gap-16">
        <h2 className="max-w-[13em] font-display text-[clamp(27px,3.4vw,52px)] leading-[1.02] font-[740] tracking-[-0.03em] text-balance">Busy this week? Let the chain down yourself.</h2>
        <p className="mt-4 max-w-[27em] text-[16px] leading-[1.5] font-[520] text-pretty sm:text-[18px] lg:mt-1">
          Sign one auto grant and the tools you pick run inside your caps without asking, for 7 days or up to 30. It is recorded on your own Stellar account, where anyone can check it.
        </p>
      </div>
      <div className="flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
        <p className="max-w-[20em] text-[18px] leading-[1.4] font-[600] text-pretty sm:text-[22px]" aria-live="polite">
          {state}
        </p>
        <Button look="stop" onClick={() => story.current?.pull()} disabled={pulled || days === 0} className="h-13 self-start px-6 text-[16px] sm:self-auto">
          Pull it up now
        </Button>
      </div>
    </Shown>
  );
}

function Never({ p }: { p: MotionValue<number> }) {
  const i = useUi((s) => s.never);
  return (
    <Shown p={p} from={0.05} to={0.95} className="flex h-full flex-col px-5 pt-24 pb-8 sm:px-8 sm:pt-[13svh]">
      <h2 className="text-[18px] font-[600] sm:text-[22px]">Some boats never reach you. An assistant can never</h2>
      <ul className="mt-3 sm:mt-5">
        {NEVER.map((n, k) => (
          <li key={n.line} className={cn("transition-opacity duration-500", k === i ? "opacity-100" : k < i ? "opacity-60" : "opacity-35")}>
            <p className="font-display text-[clamp(23px,3.5vw,54px)] leading-[1.14] font-[720] tracking-[-0.03em]">{n.line.toLowerCase()}</p>
            <div className={cn("grid transition-[grid-template-rows] duration-500 ease-out-soft", k === i ? "grid-rows-[1fr]" : "grid-rows-[0fr]")}>
              <p className="min-h-0 overflow-hidden text-[16px] font-[520] sm:text-[19px]">
                {n.why}
                <span className="block h-3" />
              </p>
            </div>
          </li>
        ))}
      </ul>
      <a href={REPORT_URL} target="_blank" rel="noreferrer" className="mt-4 w-fit text-[16px] font-[600] underline decoration-1 underline-offset-4 hover:decoration-2">
        Read the test report
      </a>
    </Shown>
  );
}

function Horn({ p, labels }: { p: MotionValue<number>; labels: RefObject<HTMLDivElement | null> }) {
  const tag = "absolute top-0 left-0 whitespace-nowrap [&>span]:block [&>span]:-translate-x-1/2 [&>span]:-translate-y-1/2";
  return (
    <>
      <div ref={labels} className="invisible fixed inset-0" aria-hidden>
        <p data-at="pera" className={tag}>
          <span className="font-display text-[clamp(26px,4.4vw,68px)] font-[760] tracking-[-0.03em]">Pera</span>
        </p>
        <p data-at="city" className={cn(tag, "hidden sm:block")}>
          <span className="text-[17px] font-[560] text-ink-2">Old city</span>
        </p>
        <p data-at="horn" className={tag}>
          <span className="-rotate-[26deg] text-[13px] font-[600] sm:text-[17px]">Golden Horn</span>
        </p>
        <p data-at="bosphorus" className={tag}>
          <span className="rotate-[62deg] text-[13px] font-[600] sm:text-[17px]">Bosphorus</span>
        </p>
        <p data-at="chain" className={tag}>
          <span className="!translate-x-4 !-translate-y-[180%] text-[15px] font-[680] sm:text-[18px]">The chain</span>
        </p>
      </div>
      <Shown p={p} from={0.36} to={0.97} className="absolute inset-x-5 bottom-7 sm:inset-x-8 lg:inset-x-auto lg:top-1/2 lg:right-[5vw] lg:bottom-auto lg:w-[min(34vw,500px)] lg:-translate-y-1/2">
        <h2 className="font-display text-[clamp(30px,4vw,62px)] leading-[1] font-[740] tracking-[-0.03em]">The chain is real.</h2>
        <div className="mt-4 space-y-3 text-[16px] leading-[1.5] font-[500] text-pretty lg:mt-6 lg:text-[18px]">
          <p>For centuries a great chain could close the mouth of the Golden Horn. Its northern end was held at Galata, on the shore people called Pera, from the Greek for the other side.</p>
          <p>It was forced once and walked around once. That is why we publish a test of everything an assistant cannot do with yours.</p>
        </div>
      </Shown>
    </>
  );
}

function Begin({ p, onOpen }: { p: MotionValue<number>; onOpen: () => void }) {
  const opacity = useTransform(p, [0.42, 0.62], [0, 1]);
  const y = useTransform(p, [0.42, 0.7], [40, 0]);
  const steps = ["Sign in with your email. The wallet is yours, and you can take its key out whenever you like.", "Name your assistant and give it the one line pera hands you.", "Ask it to buy something. Then watch the chain."];
  return (
    <motion.div style={{ opacity, y }} className="flex h-full flex-col px-5 pt-24 pb-6 sm:px-8 sm:pt-28">
      <div className="flex flex-col gap-6 lg:flex-row lg:items-start lg:justify-between lg:gap-16">
        <div>
          <h2 className="max-w-[9em] font-display text-[clamp(34px,5.2vw,84px)] leading-[0.96] font-[760] tracking-[-0.035em]">Take your end of the chain.</h2>
          <Button onClick={onOpen} className="mt-6 h-13 px-7 text-[17px] sm:mt-8">
            Open pera
          </Button>
        </div>
        <ol className="grid max-w-[27em] gap-3 text-[16px] leading-[1.45] font-[520] sm:gap-4 sm:text-[18px] lg:mt-3">
          {steps.map((s, i) => (
            <li key={s} className="flex gap-4">
              <span className="font-display font-[740] tabular-nums">{i + 1}</span>
              <span className="text-pretty">{s}</span>
            </li>
          ))}
        </ol>
      </div>
      <footer className="mt-auto flex flex-wrap items-end justify-between gap-x-8 gap-y-3 text-[14px] font-[530]">
        <p className="max-w-[32em] text-pretty">pera runs on the Stellar testnet and moves no real money. On Stellar, caps are kept by pera's own policy, not by the network.</p>
        <p className="flex flex-wrap gap-x-5 gap-y-1">
          <a href={REPO_URL} target="_blank" rel="noreferrer" className="underline-offset-4 hover:underline">
            Source
          </a>
          <a href={REPORT_URL} target="_blank" rel="noreferrer" className="underline-offset-4 hover:underline">
            Test report
          </a>
          <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noreferrer" className="underline-offset-4 hover:underline">
            Coastline © OpenStreetMap contributors
          </a>
        </p>
      </footer>
    </motion.div>
  );
}
