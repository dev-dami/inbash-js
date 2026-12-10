"use client";
import { motion, useReducedMotion } from "motion/react";

const MONTHS = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"];

function Row({ cells, id, offset, still }: { cells: readonly string[]; id: string; offset: number; still: boolean }) {
  return (
    <>
      {cells.map((c, i) => (
        <motion.span
          key={`${id}-${i}`}
          className={c === "→" ? "flap flap-arrow" : c === " " ? "flap flap-gap" : "flap"}
          initial={still ? false : { rotateX: -90, opacity: 0.2 }}
          animate={{ rotateX: 0, opacity: 1 }}
          transition={{ delay: (offset + i) * 0.03, duration: 0.28, ease: [0.2, 0.7, 0.3, 1] }}
          aria-hidden
        >
          {c === " " ? "" : c}
        </motion.span>
      ))}
    </>
  );
}

/** The route and date as rows of split-flap cells. Re-keyed per search so a new one flips. */
export function Flaps({ from, to, date }: { from: string; to: string; date: string }) {
  const still = useReducedMotion() ?? false;
  const route = [...from, "→", ...to];
  const day = date.slice(8, 10);
  const month = MONTHS[Number(date.slice(5, 7)) - 1] ?? "";
  const when = [...day, " ", ...month];
  return (
    <div className="flaps" aria-label={`${from} to ${to}, ${Number(day)} ${month}`} role="img">
      <span className="flap-row">
        <Row cells={route} id={`${from}${to}`} offset={0} still={still} />
      </span>
      <span className="flap-row flap-date">
        <Row cells={when} id={date} offset={route.length} still={still} />
      </span>
    </div>
  );
}
