"use client";

import { CodeBlock, Pre } from "fumadocs-ui/components/codeblock";
import { type ComponentProps, type MouseEvent, useState } from "react";

/** Mono `copy` label in the block's header strip, never over the code. */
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

type PreProps = ComponentProps<"pre"> & { "data-language"?: string; title?: string };

/** Code block with a header strip (language, scroll cue, copy) above an uncapped, horizontally scrolling viewport. */
export function MdxPre({ title, ...props }: PreProps) {
  const lang = title ?? props["data-language"] ?? "text";
  return (
    <CodeBlock
      {...props}
      title={<span className="ib-code-lang">{lang}</span>}
      allowCopy={false}
      Actions={CopyLabel}
      viewportProps={{ className: "ib-code-viewport" }}
    >
      <Pre>{props.children}</Pre>
    </CodeBlock>
  );
}
