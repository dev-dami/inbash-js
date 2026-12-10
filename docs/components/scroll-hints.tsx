"use client";

import { useEffect } from "react";

/** Marks the parent of every horizontally scrolling code block with data-scroll so CSS can show a `scroll →` label. */
export function ScrollHints() {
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
        if (scroller.scrollWidth > scroller.clientWidth + 1) host.setAttribute("data-scroll", "");
        else host.removeAttribute("data-scroll");
      }
    };
    check();
    window.addEventListener("resize", check);
    const t = setTimeout(check, 500);
    return () => {
      window.removeEventListener("resize", check);
      clearTimeout(t);
    };
  }, []);
  return null;
}
