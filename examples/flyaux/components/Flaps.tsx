"use client";
import { motion, useReducedMotion } from "motion/react";

/** The route as a row of split-flap cells. Re-keyed per route so a new search flips. */
export function Flaps({ from, to }: { from: string; to: string }) {
  const still = useReducedMotion() ?? false;
  const cells = [...from, "→", ...to];
  return (
    <div className="flaps" aria-label={`${from} to ${to}`} role="img">
      {cells.map((c, i) => (
        <motion.span
          key={`${from}${to}-${i}`}
          className={c === "→" ? "flap flap-arrow" : "flap"}
          initial={still ? false : { rotateX: -90, opacity: 0.2 }}
          animate={{ rotateX: 0, opacity: 1 }}
          transition={{ delay: i * 0.03, duration: 0.28, ease: [0.2, 0.7, 0.3, 1] }}
          aria-hidden
        >
          {c}
        </motion.span>
      ))}
    </div>
  );
}
