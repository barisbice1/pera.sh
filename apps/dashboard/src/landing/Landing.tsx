import { ArrowDown } from "@phosphor-icons/react";
import Lenis from "lenis";
import { AnimatePresence, motion, useScroll, useTransform, type MotionValue } from "motion/react";
import { useEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { Link, useNavigate } from "react-router-dom";

import { AgentLogo } from "@/brand/agents";
import { Stamp, StampInk } from "@/brand/Stamp";
import { useTheme } from "@/lib/theme";
import { TESTS_URL } from "@/lib/links";
import { cn } from "@/lib/utils";
import { loadDisplayFont } from "@/scene/sign";
import { Stage } from "@/scene/stage";
import { BoatButton } from "@/ui/BoatButton";
import { Button } from "@/ui/Button";

import { LINES, NEVER, REQUESTS, TOOLS } from "./copy";
import { Nav } from "./Nav";
import { still } from "./still";
import { ACTS, Story } from "./story";
import { Stream } from "./Stream";
import { ui, useUi } from "./ui";

/** How far you scroll through each act, in screens. The next one is already in place when it ends. */
const TALL: Record<(typeof ACTS)[number], number> = { hero: 1, read: 2.1, tools: 1.25, tide: 1.6, never: 1.35, horn: 1.6, begin: 1 };
// both are needed before the first picture, so they are asked for before the page is even put together
const font = loadDisplayFont();
new Image().src = still(document.documentElement.classList.contains("dark"), true);

/** Where in an act the bar at the top takes you. */
const LAND: Partial<Record<number, number>> = { 1: 0.24, 2: 0.42, 4: 0.4, 5: 0.62 };

export function Landing() {
  const canvas = useRef<HTMLCanvasElement>(null);
  const refs = useRef<Array<HTMLElement | null>>([]);
  const card = useRef<HTMLDivElement>(null);
  const labels = useRef<HTMLDivElement>(null);
  const story = useRef<Story | null>(null);
  const lenis = useRef<Lenis | null>(null);
  const [flat, setFlat] = useState(false);
  /** the scene lies over its still picture, which has done its work */
  const [settled, setSettled] = useState(false);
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

    try {
      stage = new Stage(canvas.current!, { reduced, dense: window.innerWidth > 700, night: document.documentElement.classList.contains("dark") });
      void stage.prepare();
    } catch {
      setFlat(true);
    }
    void font.then(() => {
      if (dead || !stage) return;
      stage.tired = () => {
        story.current = null;
        stage?.dispose();
        stage = null;
        ui.set({ ready: false });
        setFlat(true);
      };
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
      stage.soon(() => s.warm());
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
    const y = act ? el.offsetTop + (el.offsetHeight - window.innerHeight) * (LAND[act] ?? 0.3) : 0;
    if (lenis.current) lenis.current.scrollTo(y, { duration: 1.7 });
    else window.scrollTo({ top: y });
  };

  return (
    <div className={cn("relative text-ink transition-colors duration-700", dusk && "dark")}>
      <div className="fixed inset-0 bg-[linear-gradient(#def3f4,#7fc9cd)] dark:bg-[linear-gradient(#041a20,#0a4a54)]">
        {!settled && <img src={still(theme === "dark", !flat)} alt="" className="absolute inset-x-0 top-0 h-[100lvh] w-full object-cover" />}
        <canvas ref={canvas} onTransitionEnd={() => ready && setSettled(true)} className={cn("relative block h-[100lvh] w-full transition-opacity duration-700", ready ? "opacity-100" : "opacity-0")} aria-hidden />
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
  const { scrollYProgress } = useScroll({ target: ref, offset: ["start start", "end end"] });
  return (
    <section
      ref={(e) => {
        ref.current = e;
        refs.current[i] = e;
      }}
      style={{ height: `${(TALL[ACTS[i]!] + 1) * 100}lvh`, marginBottom: last ? 0 : "-100lvh" }}
      className="pointer-events-none relative"
    >
      <div data-pin className="sticky top-0 h-svh overflow-clip">{children(scrollYProgress)}</div>
    </section>
  );
}

/** Fades a block in and out over a part of its act, drifting with the water as it goes. */
function Shown({ p, from, to, children, className, first }: { p: MotionValue<number>; from: number; to: number; children: ReactNode; className?: string; first?: boolean }) {
  const f = 0.09;
  const opacity = useTransform(p, first ? [0, to - f, to] : [from, from + f, to - f, to], first ? [1, 1, 0] : [0, 1, 1, 0]);
  const y = useTransform(p, [from, from + f, to - f, to], [first ? 0 : 36, 0, 0, -36]);
  const visibility = useTransform(opacity, (o) => (o < 0.01 ? "hidden" : "visible"));
  return (
    <motion.div style={{ opacity, y, visibility }} className={cn("pointer-events-auto", className)}>
      {children}
    </motion.div>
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
    <motion.div ref={ref} style={{ opacity, y, pointerEvents: events }} className="flex h-full flex-col justify-end px-5 pb-5 sm:px-8 sm:pb-8 short:pb-4">
      <h1 className={cn(flat ? "my-auto font-display text-[clamp(44px,9vw,140px)] leading-[0.95] font-[760] tracking-[-0.03em]" : "sr-only")}>Nothing passes without you.</h1>
      <div className="flex flex-col gap-4 md:flex-row md:items-end md:justify-between md:gap-10">
        <div className="order-2 md:order-1 md:shrink-0 md:max-lg:w-[43%] short:shrink short:w-auto">
          <p className="max-w-[27em] text-[15.5px] leading-[1.4] font-[530] text-pretty sm:text-[18px] sm:leading-[1.45] short:max-w-[23em] short:text-[14px]">
            pera is a Stellar wallet your AI assistant can use and only you can open. It asks, you sign, and the chain comes down.
          </p>
          <div className="mt-4 hidden items-center gap-2 sm:mt-5 sm:flex short:hidden">
            <BoatButton size="lg" href="/home" onClick={(e) => (e.preventDefault(), onOpen())}>
              Open pera
            </BoatButton>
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
  const signed = phase === "opening" || phase === "passed";
  const say = phase === "arriving" ? null : phase === "opening" ? "You signed. The chain is going down." : phase === "passed" ? r.done : phase === "rejected" ? "Turned back. Nothing was signed." : phase === "refused" ? r.refused : null;
  return (
    <div className="order-1 w-full md:order-2 md:w-[410px] md:min-w-0 short:w-[430px] short:shrink-0" aria-live="polite">
      <AnimatePresence mode="popLayout" initial={false}>
        {phase !== "arriving" && (
          <motion.div key={r.title} initial={{ opacity: 0, y: 26, rotateX: -24 }} animate={{ opacity: 1, y: 0, rotateX: 0 }} exit={{ opacity: 0, y: -18 }} transition={soft} style={{ transformPerspective: 900, transformOrigin: "50% 0%" }} className="relative rounded-[20px] bg-paper p-4 text-paper-ink sm:p-5 short:grid short:grid-cols-[1fr_auto] short:items-center short:gap-x-4 short:px-4 short:py-2.5 shadow-[0_18px_40px_-18px_rgba(4,50,58,.55)]">
            {signed && (
              // a stamp may run over the edge of the paper, the ink may not
              <span className="absolute inset-0 overflow-hidden rounded-[inherit]">
                <Stamp coin={r.note?.out} className="absolute top-1/2 -right-5 -mt-[46px] w-[92px] max-[380px]:-right-6 max-[380px]:w-[82px] sm:right-3 sm:-mt-[54px] sm:w-[108px] short:right-2 short:-mt-[43px] short:w-[86px]" />
              </span>
            )}
            <p className="flex items-center gap-2 text-[14px] font-[560] text-paper-2">
              <AgentLogo name={r.agent} className="size-[18px] text-paper-ink" />
              {phase === "refused" ? `${r.agent} tried to` : `${r.agent} asks to`}
            </p>
            <p className={cn("mt-1 text-[22px] leading-tight font-[700] tracking-[-0.015em] short:mt-0 short:text-[18px]", (phase === "refused" || phase === "rejected") && "line-through decoration-[1.5px]")}>
              {r.title.replace(/^./, (c) => c.toLowerCase())}
            </p>
            <AnimatePresence mode="wait" initial={false}>
              {asking ? (
                <motion.div key="ask" className="short:col-start-2 short:row-span-2 short:row-start-1" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} transition={{ duration: 0.18 }}>
                  <p className="mt-2 text-[15px] leading-snug text-paper-2 short:hidden">“{r.reason}”</p>
                  <div className="mt-4 grid grid-cols-2 gap-2 short:mt-0 short:*:px-4">
                    <button
                      type="button"
                      onClick={() => story.current?.reject()}
                      className="h-11 rounded-[12px] border border-paper-line short:h-10 text-[15px] font-[620] transition-colors hover:border-paper-ink"
                    >
                      Reject
                    </button>
                    <button
                      type="button"
                      onPointerEnter={() => story.current?.lean(true)}
                      onPointerLeave={() => story.current?.lean(false)}
                      onClick={() => story.current?.approve()}
                      className="h-11 rounded-[12px] bg-[#0a6670] short:h-10 text-[15px] font-[620] text-white transition-colors hover:bg-[#085058]"
                    >
                      Approve
                    </button>
                  </div>
                </motion.div>
              ) : (
                <motion.p key={phase} initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0 }} transition={{ duration: 0.25 }} className={cn("mt-2 text-[15px] leading-snug text-paper-2 short:col-start-2 short:row-span-2 short:row-start-1 short:mt-0 short:w-[190px] short:text-[13px]", signed && "max-[380px]:pr-14 short:w-[214px] short:pr-[86px]")}>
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

/** The part of its act over which the open request is signed. */
const SIGN: [number, number] = [0.625, 0.665];

function Read({ p, card }: { p: MotionValue<number>; card: RefObject<HTMLDivElement | null> }) {
  const line = useUi((s) => s.line);
  const r = REQUESTS[useUi((s) => s.request)]!;
  const row = (i: number) => cn("paper-row", line === i && "is-read");
  // read to the end, then signed: the stamp comes down as you scroll, and goes up again if you go back
  const press = useTransform(p, SIGN, [1.6, 1]);
  const there = useTransform(p, [SIGN[0], SIGN[0] + 0.012], [0, 1]);
  const turn = useTransform(p, SIGN, [-22, -12]);
  // answered, so there is nothing left to press
  const ask = useTransform(p, [SIGN[0] - 0.02, SIGN[0] + 0.01], [1, 0]);
  return (
    <>
      <div ref={card} className="@container pointer-events-none invisible fixed top-0 left-0 text-paper-ink will-change-transform" aria-hidden>
        <div className="flex h-full flex-col p-[8cqw] text-[4.1cqw] leading-[1.35]">
          <div className={row(0)}>
            <p className="flex items-center gap-[2cqw] font-[600]">
              <AgentLogo name={r.agent} className="size-[6cqw]" />
              {r.agent} asks to
            </p>
            <p className="mt-[1cqw] font-display text-[8.6cqw] leading-[1.02] font-[740] tracking-[-0.03em]">{r.title}</p>
          </div>
          <div className={cn("mt-[6cqw]", row(1))}>
            <p className="font-[470]">Its reason</p>
            <p className="font-[520]">“{r.reason}”</p>
          </div>
          <dl className={cn("mt-[6cqw] border-t border-paper-ink/20", row(2))}>
            {[
              ["Moves", r.moves],
              [r.toLabel, r.to],
              ["Network", "Stellar testnet"],
            ].map(([k, v]) => (
              <div key={k} className="flex justify-between gap-[4cqw] border-b border-paper-ink/20 py-[2.1cqw]">
                <dt className="font-[470]">{k}</dt>
                <dd className="text-right font-[600]">{v}</dd>
              </div>
            ))}
          </dl>
          <div className={cn("mt-[5cqw]", row(3))}>
            <p className="font-[470]">Your rule</p>
            <p className="font-[600]">{r.rule}</p>
          </div>
          <motion.div style={{ scale: press, opacity: there, rotate: turn }} className="absolute right-[9cqw] bottom-[5cqw] w-[30.5cqw] mix-blend-multiply">
            <StampInk coin={r.note?.out} className="w-full" />
          </motion.div>
          <motion.div style={{ opacity: ask }} className="mt-auto grid grid-cols-2 gap-[2.4cqw] text-[4.2cqw] font-[640]">
            <span className="grid h-[12cqw] place-items-center rounded-[3.2cqw] border border-paper-ink/20">Reject</span>
            <span className="grid h-[12cqw] place-items-center rounded-[3.2cqw] bg-[#0a6670] text-white">Approve</span>
          </motion.div>
        </div>
      </div>
      <Shown p={p} from={0.08} to={0.82} className="absolute inset-x-5 bottom-6 sm:inset-x-8 wide:inset-x-auto wide:top-1/2 wide:right-[5vw] wide:bottom-auto wide:w-[min(38vw,560px)] wide:-translate-y-1/2 short:top-[56%] short:right-7 short:w-[46vw]">
        <h2 className="font-display text-[clamp(27px,3.7vw,58px)] leading-[1.0] font-[740] tracking-[-0.03em] text-balance short:text-[25px]">It comes folded. You get to read it.</h2>
        <ol className="mt-4 grid wide:mt-9 short:mt-3">
          {LINES.map((l, i) => (
            <li key={l.title} className={cn("[grid-area:1/1] transition-opacity duration-500 wide:[grid-area:auto]", line === i ? "opacity-100" : "opacity-0 wide:opacity-80")}>
              <p className="text-[18px] font-[660] wide:text-[21px] short:text-[16px]">{l.title}</p>
              <div className={cn("grid transition-[grid-template-rows] duration-500 ease-out-soft", line === i ? "grid-rows-[1fr]" : "wide:grid-rows-[0fr]")}>
                <p className="min-h-0 overflow-hidden text-[16px] leading-[1.5] font-[500] text-pretty wide:max-w-[27em] wide:text-[18px] short:text-[14px] short:leading-[1.4]">
                  {l.text}
                  <span className="hidden h-5 wide:block short:h-2" />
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
  return (
    <Shown p={p} from={0.1} to={0.97} className="flex h-full flex-col px-5 pt-[84px] pb-5 sm:pt-[104px] sm:px-8 sm:pb-9 landscape:pt-[13svh] short:pt-[62px] short:pb-3">
      <h2 className="font-display text-[clamp(27px,3.4vw,52px)] leading-[1.02] font-[740] tracking-[-0.03em] text-balance short:text-[23px]">Five things it can ask you for</h2>
      <ul className="mt-2 grid min-h-0 flex-1 grid-rows-5 landscape:grid-cols-5 landscape:grid-rows-1 landscape:gap-x-6 lg:landscape:gap-x-8">
        {TOOLS.map((t, k) => (
          <li key={t.word} onPointerEnter={() => ui.set({ tool: k })} onPointerLeave={() => ui.set({ tool: -1 })} className="flex min-h-0 items-center gap-3 landscape:flex-col landscape:items-stretch landscape:gap-0">
            {/* the boat itself is out on the water, under this */}
            <div data-berth className="h-full w-[36%] shrink-0 landscape:h-auto landscape:w-full landscape:shrink landscape:grow" />
            <div className="landscape:min-h-[8.6em] landscape:text-[13.5px] lg:landscape:text-[17px] short:min-h-[9.4em]">
              <h3 className="font-display text-[clamp(24px,3.5vw,54px)] leading-none font-[740] tracking-[-0.03em]">{t.word}</h3>
              <p className="mt-1.5 max-w-[17em] text-[15px] leading-[1.35] font-[530] text-pretty sm:text-[17px] landscape:mt-3 landscape:text-[1em] landscape:leading-[1.4]">{t.text}</p>
            </div>
          </li>
        ))}
      </ul>
    </Shown>
  );
}

function Tide({ p, story }: { p: MotionValue<number>; story: RefObject<Story | null> }) {
  const days = useUi((s) => s.days);
  const pulled = useUi((s) => s.pulled);
  const state = pulled ? "You pulled it up. Every boat waits for you again." : days > 0 ? "The chain is down. Boats inside your rules pass on their own." : "Time is up. The chain came back by itself.";
  return (
    <Shown p={p} from={0.05} to={0.95} className="flex h-full flex-col justify-between px-5 pt-24 pb-8 sm:px-8 sm:pb-12 short:pt-[64px] short:pb-4">
      <div className="wide:flex wide:items-start wide:justify-between wide:gap-16">
        <h2 className="max-w-[13em] font-display text-[clamp(27px,3.4vw,52px)] leading-[1.02] font-[740] tracking-[-0.03em] text-balance short:text-[23px]">Busy this week? Let the chain down yourself.</h2>
        <p className="mt-4 max-w-[27em] text-[16px] leading-[1.5] font-[520] text-pretty sm:text-[18px] wide:mt-1 short:text-[14px] short:leading-[1.4]">
          Sign one auto grant and the tools you pick run inside your caps without asking, for 7 days or up to 30. It is recorded on your own Stellar account, where anyone can check it.
        </p>
      </div>
      <div className="flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
        <p className="max-w-[20em] text-[18px] leading-[1.4] font-[600] text-pretty sm:text-[22px] short:max-w-[13em] short:text-[14px]" aria-live="polite">
          {state}
        </p>
        <Button look="stop" onClick={() => story.current?.pull()} disabled={pulled || days === 0} className="h-13 self-start px-6 text-[16px] sm:self-auto short:h-10 short:px-4">
          Pull it up now
        </Button>
      </div>
    </Shown>
  );
}

const ENDINGS = NEVER.map((n) => `${n.line}.`);

function Never({ p }: { p: MotionValue<number> }) {
  const i = useUi((s) => s.never);
  return (
    <Shown p={p} from={0.05} to={0.95} className="h-full">
      <h2 className="sr-only">Your assistant can never {NEVER.map((n) => n.line).join(", ")}.</h2>
      <div className="absolute inset-x-5 top-[15svh] font-display text-[clamp(29px,8.4vw,44px)] leading-[1.06] font-[740] tracking-[-0.03em] sm:inset-x-8 wide:top-[33svh] wide:flex wide:items-center wide:gap-[0.32em] wide:text-[clamp(23px,3.05vw,60px)] short:top-[31svh]">
        <p aria-hidden className="wide:w-[42%] wide:text-right wide:whitespace-nowrap">
          Your assistant can never
        </p>
        <Stream items={ENDINGS} className="relative mt-[1.05em] h-[2.12em] [--pitch:2.3em] wide:mt-0 wide:h-[1.06em] wide:flex-1 wide:whitespace-nowrap wide:[--pitch:1.24em]" />
      </div>
      <div className="absolute inset-x-5 bottom-6 flex flex-col gap-2 sm:inset-x-8 sm:bottom-9 short:bottom-4 sm:flex-row sm:items-end sm:justify-between sm:gap-10">
        <div className="grid max-w-[27em] text-[17px] leading-[1.45] font-[560] sm:max-w-none sm:text-[20px] short:text-[15px]">
          {NEVER.map((n, k) => (
            <p key={n.line} className={cn("[grid-area:1/1] self-end text-pretty transition-opacity", k === i ? "opacity-100 delay-160 duration-300" : "opacity-0 duration-150")}>
              {n.why}
            </p>
          ))}
        </div>
        <a href={TESTS_URL} target="_blank" rel="noreferrer" className="w-fit shrink-0 text-[16px] font-[600] underline decoration-1 underline-offset-4 hover:decoration-2">
          Read the tests
        </a>
      </div>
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
        <p data-at="horn" className={tag}>
          <span className="-rotate-[26deg] text-[13px] font-[600] sm:text-[17px]">Golden Horn</span>
        </p>
        <p data-at="bosphorus" className={tag}>
          <span className="rotate-[62deg] text-[13px] font-[600] sm:text-[17px]">Bosphorus</span>
        </p>
        <p data-at="chain" className={tag}>
          <span className="!-translate-x-1/2 !-translate-y-[190%] text-[15px] font-[680] sm:!translate-x-4 sm:!-translate-y-[180%] sm:text-[18px] short:!-translate-x-[75%] short:text-[15px]">The chain</span>
        </p>
      </div>
      <Shown p={p} from={0.26} to={0.95} className="pointer-events-auto absolute right-5 bottom-1.5 sm:right-8 sm:bottom-3">
        <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noreferrer" className="text-[11.5px] font-[560] underline-offset-2 hover:underline">
          © OpenStreetMap
        </a>
      </Shown>
      <Shown p={p} from={0.36} to={0.95} className="absolute inset-x-5 bottom-7 sm:inset-x-8 wide:inset-x-auto wide:top-1/2 wide:right-[5vw] wide:bottom-auto wide:w-[min(34vw,500px)] wide:-translate-y-1/2 short:top-[57%] short:right-8 short:w-[38vw]">
        <div aria-hidden className="map-haze absolute -inset-x-[16%] -inset-y-[24%] -z-10" />
        <h2 className="font-display text-[clamp(30px,4vw,62px)] leading-[1] font-[740] tracking-[-0.03em] short:text-[25px]">The chain is real.</h2>
        <div className="mt-4 space-y-3 text-[16px] leading-[1.5] font-[500] text-pretty wide:mt-6 wide:text-[18px] short:mt-2.5 short:space-y-2 short:text-[14px] short:leading-[1.4]">
          <p>For centuries a great chain could close the mouth of the Golden Horn. Its northern end was held at Galata, on the shore people called Pera, from the Greek for the other side.</p>
          <p>It was forced once and walked around once. That is why we publish a test of everything an assistant cannot do with yours.</p>
        </div>
      </Shown>
    </>
  );
}

function Begin({ p, onOpen }: { p: MotionValue<number>; onOpen: () => void }) {
  const opacity = useTransform(p, [0.36, 0.6], [0, 1]);
  const y = useTransform(p, [0.36, 0.66], [40, 0]);
  const rise = useTransform(p, [0.4, 0.74], [120, 0]);
  const visibility = useTransform(opacity, (o) => (o < 0.01 ? "hidden" : "visible"));
  return (
    <motion.div style={{ opacity, visibility }} className="pointer-events-auto flex h-full flex-col px-5 pt-24 pb-5 max-sm:[@media(max-height:700px)]:pt-[76px] max-sm:[@media(max-height:700px)]:pb-3 sm:px-8 sm:pt-28 sm:pb-7 short:pt-[62px] short:pb-3">
      <motion.div data-open-from style={{ y }}>
        <h2 className="max-w-[9em] font-display text-[clamp(34px,5.2vw,84px)] leading-[0.96] font-[760] tracking-[-0.035em] short:max-w-none short:text-[29px]">Take your end of the chain.</h2>
        <div className="mt-6 flex flex-wrap items-center gap-x-6 gap-y-3 sm:mt-8 short:mt-3">
          <BoatButton size="lg" href="/home" onClick={(e) => (e.preventDefault(), onOpen())}>
            Open pera
          </BoatButton>
          <Link to="/docs" className="text-[17px] font-[640] underline decoration-[1.5px] underline-offset-[5px] hover:decoration-[3px]">
            Read the docs
          </Link>
        </div>
      </motion.div>
      <motion.div data-open-to style={{ y: rise }} className="mt-auto">
        <p className="text-[14.5px] font-[530] text-pretty max-sm:text-[13.5px] short:text-[12px]">pera runs on the Stellar testnet and moves no real money. On Stellar, caps are kept by pera's own policy, not by the network.</p>
      </motion.div>
    </motion.div>
  );
}
