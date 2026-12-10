/**
 * TRANSITIONS (core/controller.ts) drawn as a schematic. Solid edges are verbs.
 * Dotted edges are reached by the work itself (the transition event's verb is null).
 */
const W = 104;
const H = 32;

type Node = { s: string; x: number; y: number };
const N: Record<string, Node> = {
  succeeded: { s: "succeeded", x: 120, y: 16 },
  failed: { s: "failed", x: 232, y: 16 },
  idle: { s: "idle", x: 16, y: 104 },
  running: { s: "running", x: 176, y: 104 },
  paused: { s: "paused", x: 336, y: 104 },
  cancelled: { s: "cancelled", x: 496, y: 104 },
};

function Box({ n }: { n: Node }) {
  return (
    <g className="ib-sd-node" data-status={n.s}>
      <rect x={n.x} y={n.y} width={W} height={H} />
      <text x={n.x + W / 2} y={n.y + H / 2 + 4} textAnchor="middle">
        {n.s}
      </text>
    </g>
  );
}

function Label({ x, y, children, anchor = "middle" }: { x: number; y: number; children: string; anchor?: "start" | "middle" | "end" }) {
  return (
    <text className="ib-sd-label" x={x} y={y} textAnchor={anchor}>
      {children}
    </text>
  );
}

export function StateDiagram() {
  const mid = 104 + H / 2;
  return (
    <figure className="ib-sd">
      <p className="ib-sd-hint" aria-hidden="true">scroll →</p>
      <div className="ib-sd-scroll">
      <svg viewBox="0 0 616 232" role="img" aria-labelledby="ib-sd-title">
        <title id="ib-sd-title">
          Controller transitions: start idle to running, pause running to paused, resume paused to running, cancel from idle, running or paused to cancelled. The work itself moves running to succeeded or failed.
        </title>
        <defs>
          <marker id="ib-arrow" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
            <path d="M0,0 L8,4 L0,8 z" className="ib-sd-head" />
          </marker>
        </defs>

        {/* verbs */}
        <path className="ib-sd-edge" d={`M${16 + W},${mid} H${176}`} markerEnd="url(#ib-arrow)" />
        <Label x={148} y={mid - 8}>start</Label>
        <path className="ib-sd-edge" d={`M${176 + W},${mid - 7} H${336}`} markerEnd="url(#ib-arrow)" />
        <Label x={308} y={mid - 14}>pause</Label>
        <path className="ib-sd-edge" d={`M${336},${mid + 7} H${176 + W}`} markerEnd="url(#ib-arrow)" />
        <Label x={308} y={mid + 22}>resume</Label>

        {/* cancel: paused direct, idle and running over the bus */}
        <path className="ib-sd-edge ib-sd-cancel" d={`M${336 + W},${mid} H${496}`} markerEnd="url(#ib-arrow)" />
        <Label x={468} y={mid - 8}>cancel</Label>
        <path className="ib-sd-edge ib-sd-cancel" d={`M68,${104 + H} V196 H${548} V${104 + H}`} markerEnd="url(#ib-arrow)" />
        <path className="ib-sd-edge ib-sd-cancel" d={`M228,${104 + H} V196`} />
        <Label x={300} y={216}>cancel · always wins · cascades to children</Label>

        {/* work exits */}
        <path className="ib-sd-edge ib-sd-work" d={`M212,104 L178,${16 + H}`} markerEnd="url(#ib-arrow)" />
        <path className="ib-sd-edge ib-sd-work" d={`M244,104 L278,${16 + H}`} markerEnd="url(#ib-arrow)" />
        <Label x={348} y={36} anchor="start">exit · verb null</Label>

        {Object.values(N).map((n) => (
          <Box key={n.s} n={n} />
        ))}
      </svg>
      </div>
      <figcaption>
        <code>TRANSITIONS</code>, drawn. Solid: a verb. Dotted: the work itself. <code>succeeded</code>, <code>failed</code> and{" "}
        <code>cancelled</code> are terminal for that lifetime.
      </figcaption>
    </figure>
  );
}
