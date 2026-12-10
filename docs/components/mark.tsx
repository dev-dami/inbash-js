/**
 * The brand mark: the four statuses a controller can be driven between
 * (TRANSITIONS in core/controller.ts) drawn as a row of cells, then the wordmark.
 */
const CELLS = ["idle", "running", "paused", "cancelled"] as const;

export function Mark({ wordmark = true }: { wordmark?: boolean }) {
  return (
    <span className="ib-mark" aria-label="inbash">
      <span className="ib-mark-cells" aria-hidden="true">
        {CELLS.map((s) => (
          <span key={s} className="ib-mark-cell" data-status={s} />
        ))}
      </span>
      {wordmark ? <span className="ib-mark-word">inbash</span> : null}
    </span>
  );
}

export type StatusName = "idle" | "running" | "paused" | "succeeded" | "failed" | "cancelled";

export function Status({ s }: { s: StatusName }) {
  return (
    <span className="ib-status" data-status={s}>
      {s}
    </span>
  );
}
