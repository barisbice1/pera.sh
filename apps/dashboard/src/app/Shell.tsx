import { ArrowUpRight, ClockCounterClockwise, House, List as ListIcon, Robot, Scales, SignOut, Tray, Wallet, Waves } from "@phosphor-icons/react";
import { AnimatePresence, motion } from "motion/react";
import { useEffect, useState, type ReactNode } from "react";
import { NavLink, useLocation } from "react-router-dom";

import { Logo } from "@/brand/Logo";
import { useLive, useMe, usePending } from "@/lib/data";
import { until } from "@/lib/format";
import { useOwner } from "@/lib/owner";
import { cn } from "@/lib/utils";
import { ThemeToggle } from "@/ui/ThemeToggle";

import { ChainLine } from "./ChainLine";


const GROUPS = [
  {
    name: "Requests",
    items: [
      { to: "/home", label: "Home", icon: House },
      { to: "/approvals", label: "Approvals", icon: Tray },
      { to: "/activity", label: "Activity", icon: ClockCounterClockwise },
    ],
  },
  {
    name: "What is allowed",
    items: [
      { to: "/assistants", label: "Assistants", icon: Robot },
      { to: "/rules", label: "Rules", icon: Scales },
      { to: "/auto", label: "Auto mode", icon: Waves },
    ],
  },
  {
    name: "Yours",
    items: [{ to: "/wallet", label: "Wallet", icon: Wallet }],
  },
];

function Links({ onGo }: { onGo?: () => void }) {
  const open = usePending().data?.length ?? 0;
  return (
    <>
      {GROUPS.map((g, i) => (
        <ul key={g.name} aria-label={g.name} className={cn("space-y-0.5", i && "mt-4 short:mt-2")}>
          <li aria-hidden className="px-3 pb-1 text-[13px] font-[560] text-ink-3">
            {g.name}
          </li>
          {g.items.map(({ to, label, icon: Icon }) => (
            <li key={to}>
              <NavLink to={to} onClick={onGo} className={({ isActive }) => cn("relative flex h-10 items-center gap-3 rounded-[10px] px-3 text-[15px] font-[560] transition-colors", isActive ? "text-ink" : "text-ink-2 hover:text-ink")}>
                {({ isActive }) => (
                  <>
                    {isActive && <motion.span layoutId="here" className="absolute inset-0 -z-10 rounded-[10px] bg-aqua/40 dark:bg-aqua/16" transition={{ type: "spring", stiffness: 480, damping: 38 }} />}
                    <Icon weight={isActive ? "fill" : "regular"} className="size-5" />
                    {label}
                    {to === "/approvals" && open > 0 && <span className="ml-auto font-[680]">{open}</span>}
                  </>
                )}
              </NavLink>
            </li>
          ))}
        </ul>
      ))}
    </>
  );
}

/** The documentation is a page of its own, so it opens beside the dashboard and not in it. */
const DocsLink = ({ className }: { className?: string }) => (
  <a href="/docs" target="_blank" className={cn("flex items-center gap-1 text-[14.5px] font-[560] text-ink-2 transition-colors hover:text-ink", className)}>
    Documentation <ArrowUpRight className="size-4" />
  </a>
);

function Mode() {
  const me = useMe().data;
  const down = me?.grant?.status === "active";
  return (
    <NavLink to="/auto" className="block overflow-clip rounded-[12px] bg-sunk px-3.5 pt-3 pb-3.5 transition-colors hover:bg-aqua/25 dark:hover:bg-aqua/10">
      <ChainLine down={down} />
      <p className="mt-2.5 text-[15px] leading-snug font-[660]">{down ? "Auto mode is on" : "pera asks first"}</p>
      <p className="text-[14px] leading-snug text-ink-2">{down ? `Asks again in ${until(me!.grant!.expiresAt)}` : "Nothing moves until you sign"}</p>
    </NavLink>
  );
}

export function Shell({ children }: { children: ReactNode }) {
  useLive();
  const { owner } = useOwner();
  const [menu, setMenu] = useState(false);
  const { pathname } = useLocation();
  const open = usePending().data?.length ?? 0;
  useEffect(() => {
    setMenu(false);
    window.scrollTo({ top: 0 });
  }, [pathname]);
  useEffect(() => {
    document.title = open ? `(${open}) pera` : "pera";
  }, [open]);

  const tabs = [...GROUPS[0]!.items.slice(0, 2), GROUPS[1]!.items[2]!];
  return (
    <div className="min-h-svh bg-ground lg:grid lg:grid-cols-[256px_minmax(0,1fr)]">
      <aside className="sticky top-0 isolate hidden h-svh flex-col overflow-y-auto border-r border-line bg-surface px-3.5 py-5 lg:flex">
        <NavLink to="/" className="mb-6 px-3 pt-1" aria-label="pera, landing page">
          <Logo />
        </NavLink>
        <nav aria-label="Dashboard">
          <Links />
        </nav>
        <div className="mt-auto space-y-3 pt-5">
          <Mode />
          <DocsLink className="px-3.5" />
          <div className="flex items-center gap-1 border-t border-line pt-3 pl-3">
            <span className="mr-auto min-w-0 truncate text-[14px] text-ink-2">{owner.email ?? "Signed in"}</span>
            <ThemeToggle />
            <button type="button" onClick={() => void owner.signOut()} title="Sign out" aria-label="Sign out" className="grid size-10 place-items-center rounded-[10px] text-ink-2 transition-colors hover:bg-ink/8 hover:text-ink">
              <SignOut className="size-5" />
            </button>
          </div>
        </div>
      </aside>

      <header className="mb-4 flex h-15 items-center border-b border-line bg-surface px-4 sm:px-5 lg:hidden">
        <NavLink to="/home" aria-label="Home" className="mr-auto">
          <Logo />
        </NavLink>
        <ThemeToggle />
      </header>

      <main className="min-w-0 px-4 pb-28 sm:px-5 lg:px-7 lg:py-7 xl:px-9">
        <motion.div key={pathname.split("/")[1]} initial={{ opacity: 0, y: 10 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.4, ease: [0.22, 1, 0.36, 1] }} className="mx-auto max-w-[1320px]">
          {children}
        </motion.div>
      </main>

      <nav aria-label="Dashboard" className="fixed inset-x-0 bottom-0 z-30 grid grid-cols-4 border-t border-line bg-surface pb-[env(safe-area-inset-bottom)] lg:hidden">
        {tabs.map(({ to, label, icon: Icon }) => (
          <NavLink key={to} to={to} className={({ isActive }) => cn("relative flex h-16 flex-col items-center justify-center gap-1 text-[12.5px] font-[580]", isActive ? "text-ink" : "text-ink-3")}>
            {({ isActive }) => (
              <>
                <Icon weight={isActive ? "fill" : "regular"} className="size-6" />
                {label}
                {to === "/approvals" && open > 0 ? ` ${open}` : ""}
              </>
            )}
          </NavLink>
        ))}
        <button type="button" onClick={() => setMenu((m) => !m)} aria-expanded={menu} className={cn("flex h-16 flex-col items-center justify-center gap-1 text-[12.5px] font-[580]", menu ? "text-ink" : "text-ink-3")}>
          <ListIcon className="size-6" />
          More
        </button>
      </nav>
      <AnimatePresence>
        {menu && (
          <>
            <motion.div initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} onClick={() => setMenu(false)} className="fixed inset-0 z-20 bg-[#021014]/45 lg:hidden" />
            <motion.div initial={{ y: "100%" }} animate={{ y: 0 }} exit={{ y: "100%" }} transition={{ type: "spring", stiffness: 380, damping: 38 }} className="fixed inset-x-0 bottom-0 isolate z-20 max-h-[calc(100svh-60px)] overflow-y-auto rounded-t-[20px] bg-surface px-4 pt-5 pb-24 lg:hidden">
              <Links onGo={() => setMenu(false)} />
              <DocsLink className="mt-4 h-10 px-3" />
              <button type="button" onClick={() => void owner.signOut()} className="mt-5 flex h-12 w-full items-center gap-3 border-t border-line px-3 text-[15px] font-[560] text-ink-2">
                <SignOut className="size-5" /> Sign out
              </button>
            </motion.div>
          </>
        )}
      </AnimatePresence>
    </div>
  );
}
