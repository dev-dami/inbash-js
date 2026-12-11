"use client";

/**
 * Our own replacements for the Fumadocs chrome, passed in through layout and
 * page slots: theme toggle, menu trigger, table of contents, the mobile
 * contents row and the previous/next rows. Mono text and hairlines only.
 */
import { useItems } from "fumadocs-ui/components/toc";
import { SidebarTrigger } from "fumadocs-ui/layouts/docs/slots/sidebar";
import type { FooterProps } from "fumadocs-ui/layouts/docs/page/slots/footer";
import type { TOCPopoverProps, TOCProps } from "fumadocs-ui/layouts/docs/page/slots/toc";
import { useTheme } from "fumadocs-ui/provider/base";
import Link from "next/link";
import { type ComponentProps, type ReactNode, createContext, use, useEffect, useState } from "react";

/* ---- section number, shared by the TOC and the mobile contents row ---- */

const SectionContext = createContext<string>("");

export function Section({ value, children }: { value: string; children: ReactNode }) {
  return <SectionContext value={value}>{children}</SectionContext>;
}

interface Numbered {
  url: string;
  title: ReactNode;
  depth: number;
  active: boolean;
  /** "§5.3" for h2 entries, "" for deeper ones. */
  num: string;
  /** Number of the h2 this entry belongs to. */
  parent: string;
}

function useNumbered(): Numbered[] {
  const sec = use(SectionContext);
  const items = useItems();
  let n = 0;
  return items.map((item) => {
    const { url, title, depth } = item.original;
    if (depth <= 2) n += 1;
    const num = sec ? `§${sec}.${n}` : "";
    return { url, title, depth, active: item.active, num: depth <= 2 ? num : "", parent: num };
  });
}

/* ---- theme: `light / dark` as text ---- */

export function ThemeText() {
  const { resolvedTheme, setTheme } = useTheme();
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);
  const current = mounted ? resolvedTheme : undefined;
  return (
    <div className="ib-theme" role="group" aria-label="Colour theme">
      {(["light", "dark"] as const).map((t, i) => (
        <span key={t}>
          {i > 0 ? <span className="ib-theme-sep">/</span> : null}
          <button type="button" aria-pressed={current === t} data-on={current === t} onClick={() => setTheme(t)}>
            {t}
          </button>
        </span>
      ))}
    </div>
  );
}

/* ---- mobile menu trigger: the word, not an icon ---- */

export function MenuTrigger({ children: _icon, className: _cls, ...props }: ComponentProps<"button">) {
  return (
    <SidebarTrigger {...props} className="ib-menu">
      menu
    </SidebarTrigger>
  );
}

/* ---- desktop table of contents (right rail) ---- */

export function Contents({ header, footer }: TOCProps) {
  const items = useNumbered();
  if (items.length === 0 && !header) return null;
  return (
    <div id="nd-toc" className="ib-toc">
      {header}
      {items.length > 0 ? (
        <nav aria-labelledby="ib-toc-title">
          <p id="ib-toc-title" className="ib-toc-title">
            contents
          </p>
          <ol className="ib-toc-list">
            {items.map((it) => (
              <li key={it.url} data-depth={it.depth}>
                <a href={it.url} data-active={it.active}>
                  {it.depth <= 2 ? <span className="ib-toc-num">{it.num}</span> : null}
                  <span>{it.title}</span>
                </a>
              </li>
            ))}
          </ol>
        </nav>
      ) : null}
      {footer}
    </div>
  );
}

/* ---- mobile contents row: `§5.1 The interface ▾` ---- */

export function ContentsRow(_props: TOCPopoverProps) {
  const items = useNumbered();
  const sec = use(SectionContext);
  const [open, setOpen] = useState(false);
  if (items.length === 0) return null;
  const current = items.findLast((it) => it.active);
  const num = current ? current.num || current.parent : sec ? `§${sec}` : "";
  const label = current ? current.title : "contents";
  return (
    <div className="ib-tocbar" data-open={open}>
      <button type="button" className="ib-tocbar-row" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
        {num ? <span className="ib-toc-num">{num}</span> : null}
        <span className="ib-tocbar-label">{label}</span>
        <span className="ib-tocbar-caret" aria-hidden="true">
          {open ? "▴" : "▾"}
        </span>
      </button>
      {open ? (
        <ol className="ib-toc-list ib-tocbar-list">
          {items.map((it) => (
            <li key={it.url} data-depth={it.depth}>
              <a href={it.url} data-active={it.active} onClick={() => setOpen(false)}>
                {it.depth <= 2 ? <span className="ib-toc-num">{it.num}</span> : null}
                <span>{it.title}</span>
              </a>
            </li>
          ))}
        </ol>
      ) : null}
    </div>
  );
}

/* ---- previous / next: two hairline rows ---- */

export function PageNav({ items }: FooterProps) {
  const { previous, next } = items ?? {};
  if (!previous && !next) return null;
  return (
    <nav className="ib-pagenav" aria-label="Pages">
      {previous ? (
        <Link href={previous.url} className="ib-pagenav-row" rel="prev">
          <span aria-hidden="true">←</span> {previous.name}
        </Link>
      ) : (
        <span />
      )}
      {next ? (
        <Link href={next.url} className="ib-pagenav-row ib-pagenav-next" rel="next">
          {next.name} <span aria-hidden="true">→</span>
        </Link>
      ) : null}
    </nav>
  );
}
