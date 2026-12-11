"use client";

import { motion, useReducedMotion } from "motion/react";
import { useEffect, useState } from "react";
import type { StatusName } from "./mark";

/** One line of the event stream, in the shape of RuntimeEvent (core/events.ts). */
export interface LedgerLine {
  seq: number;
  source: string;
  type: string;
  data: string;
  /** For controller.transition lines: the status reached, which colours the line. */
  to?: StatusName;
}

/**
 * A cron job fires a process, the process is paused, then the job is
 * cancelled and the cancel cascades to the paused child. Event types and
 * semantics are the ones in core/events.ts and core/controller.ts.
 */
export const CASCADE: LedgerLine[] = [
  { seq: 40, source: "job:digest", type: "controller.transition", data: "start  idle→running", to: "running" },
  { seq: 41, source: "job:digest", type: "job.fired", data: "run=process:7 reason=schedule" },
  { seq: 42, source: "process:7", type: "controller.registered", data: "kind=process parent=job:digest" },
  { seq: 43, source: "process:7", type: "controller.transition", data: "start  idle→running", to: "running" },
  { seq: 44, source: "process:7", type: "process.spawned", data: "pid=212" },
  { seq: 45, source: "process:7", type: "controller.transition", data: "pause  running→paused", to: "paused" },
  { seq: 46, source: "job:digest", type: "controller.transition", data: "cancel running→cancelled", to: "cancelled" },
  { seq: 47, source: "process:7", type: "controller.transition", data: "cancel paused→cancelled", to: "cancelled" },
];

export function Ledger({
  lines = CASCADE,
  title = "event stream",
  replay = true,
  intervalMs = 650,
}: {
  lines?: LedgerLine[];
  title?: string;
  replay?: boolean;
  intervalMs?: number;
}) {
  const reduce = useReducedMotion();
  const animate = replay && !reduce;
  const [count, setCount] = useState(animate ? 0 : lines.length);

  useEffect(() => {
    if (!animate) {
      setCount(lines.length);
      return;
    }
    setCount(0);
    let n = 0;
    const timer = setInterval(() => {
      n += 1;
      setCount(n);
      if (n >= lines.length) clearInterval(timer);
    }, intervalMs);
    return () => clearInterval(timer);
  }, [animate, lines, intervalMs]);

  const head = lines[Math.max(0, count - 1)];

  return (
    <figure className="ib-ledger" aria-label={`${title}, ${lines.length} events`}>
      <figcaption className="ib-ledger-head">
        <span>{title}</span>
        <span className="ib-ledger-seq">seq {head ? String(head.seq).padStart(4, "0") : "----"}</span>
      </figcaption>
      <ol className="ib-ledger-body">
        {lines.map((line, i) => (
          <motion.li
            key={line.seq}
            className="ib-ledger-line"
            data-to={line.to}
            initial={false}
            animate={i < count ? { opacity: 1, y: 0 } : { opacity: 0, y: 4 }}
            transition={{ duration: 0.22, ease: [0.2, 0, 0, 1] }}
            aria-hidden={i >= count}
          >
            <span className="ib-l-seq">{String(line.seq).padStart(4, "0")}</span>
            <span className="ib-l-src">{line.source}</span>
            <span className="ib-l-type">{line.type}</span>
            <span className="ib-l-data">{line.data}</span>
          </motion.li>
        ))}
      </ol>
    </figure>
  );
}
