// The documentation: a page of its own beside the product, made for reading. Nothing of the
// dashboard is around it, and it opens without signing in.
import { ArrowLeft, ArrowRight, GithubLogo, List as ListIcon, MagnifyingGlass, X } from "@phosphor-icons/react";
import type { Tokens } from "marked";
import { AnimatePresence, motion } from "motion/react";
import { useEffect, useMemo, useState } from "react";
import { Link, NavLink, useLocation, useParams } from "react-router-dom";

import { Logo } from "@/brand/Logo";
import { REPO_URL } from "@/lib/links";
import { cn } from "@/lib/utils";
import { Copy } from "@/ui/kit";
import { ThemeToggle } from "@/ui/ThemeToggle";

import { lex, Markdown, plain, slugOf } from "./Markdown";
import { GROUPS, hrefOf, PAGES, type Page } from "./pages";
import { Search } from "./Search";

const MAC = /Mac|iPhone|iPad/.test(navigator.userAgent);

function Pages({ onGo }: { onGo?: () => void }) {
  return (
    <nav aria-label="Documentation" className="space-y-8">
      {GROUPS.map((g) => (
        <section key={g.name}>
          <h2 className="mb-2.5 text-[15px] font-[680] tracking-[-0.01em]">{g.name}</h2>
          <ul className="border-l border-line-strong/70">
            {g.pages.map((p) => (
              <li key={p.slug}>
                <NavLink to={hrefOf(p)} end onClick={onGo} className={({ isActive }) => cn("relative -ml-px block py-[7px] pl-4 text-[15px] leading-snug transition-colors", isActive ? "font-[620] text-ink" : "text-ink-2 hover:text-ink")}>
                  {({ isActive }) => (
                    <>
                      {isActive && <motion.span layoutId={onGo ? "doc-m" : "doc"} transition={{ type: "spring", stiffness: 460, damping: 40 }} className="absolute inset-y-1 left-0 w-[2.5px] rounded-full bg-turquoise" />}
                      {p.title}
                    </>
                  )}
                </NavLink>
              </li>
            ))}
          </ul>
        </section>
      ))}
    </nav>
  );
}

/** The headings of the page, with the one you are reading marked. */
function Contents({ heads }: { heads: Array<{ id: string; text: string }> }) {
  const [here, setHere] = useState(heads[0]?.id);
  useEffect(() => {
    const read = () => {
      let at = heads[0]?.id;
      for (const h of heads) {
        const el = document.getElementById(h.id);
        if (el && el.getBoundingClientRect().top < 140) at = h.id;
      }
      // the last section may be too short to ever reach the top
      if (window.innerHeight + window.scrollY > document.documentElement.scrollHeight - 4 && window.scrollY > 0) at = heads[heads.length - 1]?.id;
      setHere(at);
    };
    read();
    window.addEventListener("scroll", read, { passive: true });
    return () => window.removeEventListener("scroll", read);
  }, [heads]);
  return (
    <nav aria-label="On this page" className="text-[14.5px] leading-snug">
      <p className="pl-4 font-[640]">On this page</p>
      <ul className="mt-2.5 border-l border-line-strong/60">
        {heads.map((h) => (
          <li key={h.id}>
            <a href={`#${h.id}`} aria-current={here === h.id ? "true" : undefined} className={cn("-ml-px block border-l-2 py-1.5 pl-3.5 text-pretty transition-colors", here === h.id ? "border-turquoise font-[620] text-ink" : "border-transparent text-ink-2 hover:text-ink")}>
              {h.text}
            </a>
          </li>
        ))}
      </ul>
    </nav>
  );
}

function Turn({ page, next }: { page: Page; next?: boolean }) {
  return (
    <Link to={hrefOf(page)} rel={next ? "next" : "prev"} className={cn("group rounded-[14px] border border-line px-5 py-4 transition-colors hover:border-turquoise hover:bg-surface", next && "text-right sm:col-start-2")}>
      <span className={cn("flex items-center gap-1.5 text-[14.5px] text-ink-2", next && "justify-end")}>
        {!next && <ArrowLeft className="size-4 transition-transform group-hover:-translate-x-0.5" />}
        {next ? "Next" : "Previous"}
        {next && <ArrowRight className="size-4 transition-transform group-hover:translate-x-0.5" />}
      </span>
      <span className="mt-0.5 block text-[17px] leading-snug font-[660]">{page.title}</span>
    </Link>
  );
}

export default function Docs() {
  const { slug = "" } = useParams();
  const { hash, pathname } = useLocation();
  const [search, setSearch] = useState(false);
  const [menu, setMenu] = useState(false);
  const i = PAGES.findIndex((p) => p.slug === slug);
  const page = PAGES[i];
  const tokens = useMemo(() => (page ? lex(page.body) : []), [page]);
  const heads = useMemo(
    () =>
      tokens
        .filter((t) => t.type === "heading" && (t as Tokens.Heading).depth === 2)
        .map((t) => plain((t as Tokens.Heading).tokens))
        .map((text) => ({ text, id: slugOf(text) })),
    [tokens],
  );

  useEffect(() => {
    document.title = page && page.slug ? `${page.title} · pera docs` : "pera docs";
  }, [page]);
  useEffect(() => {
    setMenu(false);
    const el = hash && document.getElementById(decodeURIComponent(hash.slice(1)));
    if (el) el.scrollIntoView();
    else window.scrollTo({ top: 0 });
  }, [pathname, hash]);
  useEffect(() => {
    const on = (e: KeyboardEvent) => {
      const typing = (e.target as HTMLElement).closest?.("input, textarea");
      if ((e.key.toLowerCase() === "k" && (e.metaKey || e.ctrlKey)) || (e.key === "/" && !typing)) {
        e.preventDefault();
        setSearch(true);
      }
    };
    window.addEventListener("keydown", on);
    return () => window.removeEventListener("keydown", on);
  }, []);

  const group = GROUPS.find((g) => page && g.pages.includes(page))?.name;
  return (
    <div className="min-h-svh bg-bg">
      <header className="sticky top-0 z-30 border-b border-line bg-bg">
        <div className="mx-auto flex h-16 max-w-[1400px] items-center gap-3 px-5 sm:gap-4 sm:px-7">
          <Link to="/" aria-label="pera, landing page">
            <Logo />
          </Link>
          <Link to="/docs" className="border-l border-line-strong py-0.5 pl-3 text-[16px] leading-none font-[560] text-ink-2 hover:text-ink sm:pl-4">
            Docs
          </Link>
          <button type="button" onClick={() => setSearch(true)} aria-label="Search the docs" className="ml-auto flex h-10 items-center gap-2.5 rounded-[10px] text-[15px] text-ink-2 transition-colors hover:text-ink max-md:w-10 max-md:justify-center md:mr-auto md:ml-8 md:w-[300px] md:border md:border-line-strong/70 md:bg-surface md:px-3 md:hover:border-line-strong">
            <MagnifyingGlass className="size-5" />
            <span className="max-md:hidden">Search</span>
            <kbd className="ml-auto font-sans text-[14px] text-ink-3 max-md:hidden">{MAC ? "⌘ K" : "Ctrl K"}</kbd>
          </button>
          <a href={REPO_URL} target="_blank" rel="noreferrer" aria-label="Source on GitHub" title="Source on GitHub" className="grid size-10 place-items-center rounded-[10px] transition-colors hover:bg-ink/8 max-sm:hidden">
            <GithubLogo className="size-[22px]" />
          </a>
          <ThemeToggle className="max-sm:-mr-2 sm:-ml-3" />
          <Link to="/home" className="grid h-10 place-items-center rounded-[10px] border border-line-strong px-4 text-[15px] font-[620] transition-colors hover:border-ink max-sm:hidden">
            Open pera
          </Link>
        </div>
        {/* on a narrow page: where you are, and the way to every other page */}
        <button type="button" onClick={() => setMenu(true)} aria-expanded={menu} className="flex h-12 w-full items-center gap-2.5 border-t border-line px-5 text-left text-[15px] sm:px-7 lg:hidden">
          <ListIcon className="size-5 shrink-0" />
          <span className="truncate">
            {group && <span className="text-ink-2">{group} / </span>}
            <span className="font-[600]">{page?.title ?? "All pages"}</span>
          </span>
        </button>
      </header>

      <AnimatePresence>
        {menu && (
          <motion.div key="menu" className="fixed inset-0 z-40 lg:hidden" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} transition={{ duration: 0.2 }}>
            <button type="button" tabIndex={-1} aria-label="Close" onClick={() => setMenu(false)} className="absolute inset-0 bg-[#021014]/50" />
            <motion.div initial={{ x: "-100%" }} animate={{ x: 0 }} exit={{ x: "-100%" }} transition={{ type: "spring", stiffness: 380, damping: 40 }} className="absolute inset-y-0 left-0 w-[min(86vw,340px)] overflow-y-auto bg-bg px-5 pt-3.5 pb-12">
              <div className="mb-6 flex items-center justify-between">
                <Logo />
                <button type="button" onClick={() => setMenu(false)} aria-label="Close the pages" className="-mr-2 grid size-10 place-items-center rounded-[10px] hover:bg-ink/8">
                  <X className="size-5" />
                </button>
              </div>
              <Pages onGo={() => setMenu(false)} />
              <Link to="/home" className="mt-8 grid h-12 place-items-center rounded-[12px] bg-action text-[16px] font-[640] text-on-action">
                Open pera
              </Link>
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>

      <div className="mx-auto flex max-w-[1400px] gap-12 px-5 sm:px-7 xl:gap-16">
        <aside className="sticky top-16 hidden h-[calc(100svh-64px)] w-[224px] shrink-0 overflow-y-auto pt-10 pb-12 [scrollbar-width:none] lg:block">
          <Pages />
        </aside>

        <main className="min-w-0 flex-1 pt-8 pb-24 sm:pt-12">
          <motion.div key={slug} initial={{ opacity: 0, y: 10 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.45, ease: [0.22, 1, 0.36, 1] }} className="mx-auto max-w-[740px]">
            {page ? (
              <>
                <article>
                  <header className="mb-9">
                    <h1 className="font-display text-[clamp(33px,4.4vw,50px)] leading-[1.02] font-[740] tracking-[-0.032em] text-balance">{page.title}</h1>
                    <p className="mt-3.5 text-[19px] leading-[1.42] text-pretty text-ink-2">{page.lead}</p>
                    <Copy text={`# ${page.title}\n\n${page.lead}\n\n${page.body}`} label="Copy page as Markdown" className="mt-3 -ml-3" />
                  </header>
                  <Markdown tokens={tokens} />
                </article>
                <nav aria-label="Previous and next page" className="mt-16 grid gap-3 border-t border-line pt-8 sm:grid-cols-2">
                  {PAGES[i - 1] && <Turn page={PAGES[i - 1]!} />}
                  {PAGES[i + 1] && <Turn page={PAGES[i + 1]!} next />}
                </nav>
              </>
            ) : (
              <>
                <h1 className="font-display text-[clamp(33px,4.4vw,50px)] leading-[1.02] font-[740] tracking-[-0.032em]">There is no such page</h1>
                <p className="mt-3 text-[18px] text-ink-2">It may have moved. The list of pages has everything there is.</p>
                <Link to="/docs" className="mt-6 inline-block text-[17px] font-[640] text-action underline underline-offset-4">
                  To the first page
                </Link>
              </>
            )}
          </motion.div>
        </main>

        <aside className="sticky top-16 hidden h-fit max-h-[calc(100svh-64px)] w-[200px] shrink-0 overflow-y-auto pt-12 pb-10 xl:block">{heads.length > 1 && <Contents key={slug} heads={heads} />}</aside>
      </div>
      <Search open={search} onOpenChange={setSearch} />
    </div>
  );
}
