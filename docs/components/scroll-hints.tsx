"use client";

import { usePathname } from "next/navigation";
import { useEffect } from "react";

/**
 * Marks the parent of every code block whose content is wider than its box
 * with data-scroll, so CSS shows a `scroll →` cue only where scrolling is real.
 * Re-checks after fonts load, on resize and on every route change.
 */
export function ScrollHints() {
  const pathname = usePathname();
  useEffect(() => {
    const check = () => {
      for (const pre of document.querySelectorAll("pre")) {
        let scroller: HTMLElement = pre;
        while (scroller.parentElement && !/auto|scroll/.test(getComputedStyle(scroller).overflowX)) {
          if (scroller.parentElement.tagName === "FIGURE" || scroller.parentElement === document.body) break;
          scroller = scroller.parentElement;
        }
        const host = scroller.parentElement;
        if (!host) continue;
        // scrollWidth counts the code's trailing padding, so a line that just fits still
        // "overflows" by that much. Compare the text's own extent with the visible width.
        let right = 0;
        for (const span of pre.querySelectorAll("span")) {
          if (span.children.length > 0) continue; // leaf tokens only: a line span is as wide as its box
          for (const r of span.getClientRects()) right = Math.max(right, r.right);
        }
        const textEnd = right - scroller.getBoundingClientRect().left + scroller.scrollLeft;
        if (textEnd > scroller.clientWidth + 2) host.setAttribute("data-scroll", "");
        else host.removeAttribute("data-scroll");
      }
    };
    check();
    void document.fonts?.ready.then(check);
    window.addEventListener("resize", check);
    const t = setTimeout(check, 500);
    return () => {
      window.removeEventListener("resize", check);
      clearTimeout(t);
    };
  }, [pathname]);
  return null;
}
