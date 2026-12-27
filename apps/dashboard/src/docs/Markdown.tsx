// The pages are Markdown files; this turns them into React, element by element, so that nothing in
// them is ever put on the page as raw HTML.
import { Info } from "@phosphor-icons/react";
import { marked, type Token, type Tokens } from "marked";
import { Fragment, type ReactNode } from "react";
import { Link } from "react-router-dom";

import { cn } from "@/lib/utils";
import { Copy } from "@/ui/kit";

import { Connect, RuleTable, Verdicts } from "./parts";

export const slugOf = (text: string) =>
  text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");

/** The words of a token, without its marks. */
export function plain(t: Token | Token[] | undefined): string {
  if (!t) return "";
  if (Array.isArray(t)) return t.map(plain).join("");
  if (t.type === "list") return (t as Tokens.List).items.map((i) => plain(i.tokens)).join(" ");
  if (t.type === "table") return [(t as Tokens.Table).header, ...(t as Tokens.Table).rows].map((r) => r.map((c) => plain(c.tokens)).join(" ")).join(" ");
  if ("tokens" in t && t.tokens) return plain(t.tokens) + (t.type === "paragraph" || t.type === "text" ? " " : "");
  return "text" in t && typeof t.text === "string" ? unescape(t.text) : "";
}

const NAMED: Record<string, string> = { "&lt;": "<", "&gt;": ">", "&amp;": "&", "&quot;": '"', "&#39;": "'" };
const unescape = (s: string) => s.replace(/&(lt|gt|amp|quot|#39);/g, (m) => NAMED[m] ?? m);

const link = "font-[600] text-action underline decoration-1 underline-offset-[3px] hover:decoration-2";

function inline(tokens: Token[] | undefined): ReactNode {
  return tokens?.map((t, i) => {
    switch (t.type) {
      case "strong":
        return (
          <strong key={i} className="font-[680] text-ink">
            {inline(t.tokens)}
          </strong>
        );
      case "em":
        return <em key={i}>{inline(t.tokens)}</em>;
      case "codespan":
        return (
          <code key={i} className={cn("rounded-[6px] bg-sunk px-[0.36em] py-[0.12em] font-mono text-[0.88em] text-ink", (t.text as string).length < 24 ? "whitespace-nowrap" : "[overflow-wrap:anywhere]")}>
            {unescape(t.text as string)}
          </code>
        );
      case "br":
        return <br key={i} />;
      case "link": {
        const { href } = t as Tokens.Link;
        if (href.startsWith("/"))
          return (
            <Link key={i} to={href} className={link}>
              {inline(t.tokens)}
            </Link>
          );
        return (
          <a key={i} href={href} target="_blank" rel="noreferrer" className={link}>
            {inline(t.tokens)}
          </a>
        );
      }
      default:
        return <Fragment key={i}>{"tokens" in t && t.tokens ? inline(t.tokens) : unescape("text" in t ? String(t.text) : "")}</Fragment>;
    }
  });
}

/** Just enough colour to read a snippet by: comments, strings, names. */
function paint(code: string, lang: string): ReactNode {
  if (lang === "text") return code;
  const parts = code.split(/("(?:[^"\\\n]|\\.)*"|'[^']*'|(?:^|(?<=\s))#[^\n]*)/gm);
  return parts.map((p, i) => {
    if (i % 2 === 0) return p;
    if (p.startsWith("#"))
      return (
        <span key={i} className="text-ink-3">
          {p}
        </span>
      );
    const name = lang === "json" && /^\s*:/.test(parts[i + 1] ?? "");
    return (
      <span key={i} className={name ? "font-[560]" : "text-action"}>
        {p}
      </span>
    );
  });
}

const LANG: Record<string, string> = { sh: "Terminal", json: "JSON", toml: "TOML", yaml: "YAML", text: "Text" };

export function Snippet({ code, lang, className }: { code: string; lang: string; className?: string }) {
  return (
    <figure className={cn("overflow-clip rounded-[14px] border border-line bg-sunk", className)}>
      <figcaption className="flex h-10 items-center justify-between border-b border-line pr-1 pl-4 text-[14px] font-[580] text-ink-2">
        {LANG[lang] ?? lang}
        <Copy text={code} className="h-8" />
      </figcaption>
      <pre tabIndex={0} className={cn("overflow-x-auto px-4 py-3.5 font-mono text-[14px] leading-[1.65]", lang === "sh" && "break-words whitespace-pre-wrap")}>
        {paint(code, lang)}
      </pre>
    </figure>
  );
}

function Table({ t }: { t: Tokens.Table }) {
  return (
    <div className="my-6 overflow-x-auto rounded-[14px] border border-line bg-surface">
      <table className="w-full border-collapse text-left text-[15.5px] leading-[1.45] max-sm:block">
        <thead className="bg-sunk text-[14.5px] max-sm:hidden">
          <tr>
            {t.header.map((h, i) => (
              <th key={i} scope="col" className="px-4 py-2.5 font-[640]">
                {inline(h.tokens)}
              </th>
            ))}
          </tr>
        </thead>
        <tbody className="max-sm:block">
          {t.rows.map((r, i) => (
            <tr key={i} className="border-line align-top not-first:border-t max-sm:block max-sm:px-4 max-sm:py-3 sm:border-t">
              {r.map((c, k) => (
                <td key={k} className={cn("max-sm:block sm:px-4 sm:py-2.5", k === 0 ? "font-[560] text-ink" : "text-ink-2 max-sm:mt-0.5", k > 0 && !plain(c.tokens) && "max-sm:hidden")}>
                  {/* on a phone a row is a little card, so the column's name goes with the words */}
                  {k > 0 && r.length > 2 && <span className="font-[600] text-ink sm:hidden">{plain(t.header[k]!.tokens)}: </span>}
                  {inline(c.tokens)}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function block(t: Token, i: number): ReactNode {
  switch (t.type) {
    case "heading": {
      const { depth, tokens } = t as Tokens.Heading;
      const id = slugOf(plain(tokens));
      const H = depth <= 2 ? "h2" : "h3";
      return (
        <H key={i} id={id} className={cn("group scroll-mt-32 lg:scroll-mt-24 font-[700] tracking-[-0.018em] text-balance text-ink", H === "h2" ? "mt-12 mb-3 text-[25px] leading-[1.15] first:mt-0" : "mt-8 mb-2 text-[19px] leading-tight")}>
          <a href={`#${id}`} className="underline-offset-[5px] hover:underline hover:decoration-1">
            {inline(tokens)}
          </a>
        </H>
      );
    }
    case "paragraph":
      return (
        <p key={i} className="my-4 text-pretty first:mt-0">
          {inline((t as Tokens.Paragraph).tokens)}
        </p>
      );
    case "list": {
      const { ordered, items } = t as Tokens.List;
      const L = ordered ? "ol" : "ul";
      return (
        <L key={i} className={cn("my-4 space-y-2.5 pl-[1.4em]", ordered ? "list-decimal marker:font-[660] marker:text-ink" : "list-disc marker:text-turquoise")}>
          {items.map((it, k) => (
            <li key={k} className="pl-1.5 text-pretty">
              {it.tokens.map((x, n) => (x.type === "text" ? <Fragment key={n}>{inline((x as Tokens.Text).tokens)}</Fragment> : block(x, n)))}
            </li>
          ))}
        </L>
      );
    }
    case "blockquote":
      return (
        <aside key={i} className="my-6 flex gap-3.5 rounded-[14px] bg-aqua/22 px-4.5 py-4 text-ink dark:bg-aqua/11 [&_p]:my-0">
          <Info weight="fill" className="mt-[0.2em] size-5 shrink-0 text-action" />
          <div>{(t as Tokens.Blockquote).tokens.map(block)}</div>
        </aside>
      );
    case "table":
      return <Table key={i} t={t as Tokens.Table} />;
    case "code": {
      const { lang = "text", text } = t as Tokens.Code;
      if (lang === "verdicts") return <Verdicts key={i} />;
      if (lang === "connect") return <Connect key={i} />;
      if (lang === "rules") return <RuleTable key={i} verdict={text.trim() as "deny" | "ask" | "allow"} />;
      return <Snippet key={i} code={text} lang={lang} className="my-5" />;
    }
    default:
      return null;
  }
}

export const lex = (md: string) => marked.lexer(md);

export const Markdown = ({ tokens }: { tokens: Token[] }) => <div className="text-[17px] leading-[1.62] text-ink-2">{tokens.map(block)}</div>;
