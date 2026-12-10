"use client";

import { CodeBlock, Pre } from "fumadocs-ui/components/codeblock";
import { type ComponentProps, type MouseEvent, useState } from "react";

/** Mono `copy` label in place of the Fumadocs clipboard icon. Hidden < 640px by CSS. */
function CopyLabel({ className }: { className?: string }) {
  const [done, setDone] = useState(false);
  const onClick = (e: MouseEvent<HTMLButtonElement>) => {
    const pre = e.currentTarget.closest("figure")?.querySelector("pre");
    if (!pre) return;
    void navigator.clipboard.writeText(pre.textContent ?? "").then(() => {
      setDone(true);
      setTimeout(() => setDone(false), 1500);
    });
  };
  return (
    <div className={className}>
      <button type="button" className="ib-copy" aria-live="polite" onClick={onClick}>
        {done ? "copied" : "copy"}
      </button>
    </div>
  );
}

export function MdxPre(props: ComponentProps<"pre">) {
  return (
    <CodeBlock {...props} allowCopy={false} Actions={CopyLabel}>
      <Pre>{props.children}</Pre>
    </CodeBlock>
  );
}
