"use client";
import { useEffect, useState } from "react";
import { ControllerVerbs, EventLog, InbashProvider } from "@inbash/react";
import type { RuntimeEvent } from "inbash";
import { FLIGHT_SEARCH_JOB, RESULT_TTL_S } from "@/lib/runtime.ts";
import type { FlyauxRuntime } from "@/lib/runtime.ts";

const LEDGER_TYPES = ["op.dispatched", "process.exited", "request.response", "store.written"] as const;

type Tone = "idle" | "running" | "done" | "failed" | "paused";

/** One plain line for the machine's state, shared by the panel and the mobile strip. */
function machineLine(rt: FlyauxRuntime): { tone: Tone; text: string } {
  const m = rt.boot.machine;
  if (rt.boot.error || rt.setup === "failed") return { tone: "failed", text: "machine failed" };
  if (!m) return { tone: "idle", text: "starting machine" };
  const phase = m.detail.phase;
  if (phase !== "ready") {
    const { bytesFetched, bytesTotal } = m.detail.image;
    const pct = bytesTotal ? ` ${Math.round((bytesFetched / bytesTotal) * 100)}%` : "";
    return { tone: "running", text: `${phase}${phase === "fetching-image" ? pct : ""}` };
  }
  if (rt.run?.phase === "running") return { tone: "running", text: "searching" };
  if (!rt.ready) return { tone: "running", text: "installing scripts" };
  return { tone: "done", text: "ready" };
}

const kb = (n: number) => (n < 1024 ? `${n} B` : `${(n / 1024).toFixed(1)} KB`);

function opText(e: RuntimeEvent): string {
  switch (e.type) {
    case "op.dispatched": {
      const op = e.data.envelope.op;
      const detail =
        op.op === "net.fetch" ? new URL(op.spec.url, "http://x").pathname : op.op === "exec" ? (op.spec.label ?? "") : "key" in op ? String(op.key) : "";
      return `${op.op} ${detail}`.trim();
    }
    case "process.exited":
      return `exit ${e.data.exitCode ?? e.data.signal} · ${Math.round(e.data.durationMs)} ms`;
    case "request.response":
      return `${e.data.httpStatus} · ${kb(e.data.bytes)} · ${e.data.cache}`;
    case "store.written":
      return `${e.data.op} ${e.data.key} r${e.data.rev}`;
    default:
      return "";
  }
}

function LedgerRow({ e }: { e: RuntimeEvent }) {
  const env = e.type === "op.dispatched" ? e.data.envelope : null;
  return (
    <span className="lrow" data-op={env?.op.op} data-origin={env?.origin}>
      <span className="l-seq">{String(e.seq).padStart(4, "0")}</span>
      <span className="l-src">{env ? env.origin.split(":")[0] : e.source.split(":")[0]}</span>
      <span className="l-type">{e.type}</span>
      <span className="l-data">{opText(e)}</span>
    </span>
  );
}

/** Seconds until `at`, ticking once a second. */
function useCountdown(at: number | null): number | null {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (at === null) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [at]);
  return at === null ? null : Math.max(0, Math.round((at - now) / 1000));
}

/** Mobile only: one line above the results that says what the device is doing. */
export function DeviceStrip({ rt }: { rt: FlyauxRuntime }) {
  const line = machineLine(rt);
  return (
    <a className="device-strip" href="#device-h">
      <span>On this device:</span> <span className={`dot dot-${line.tone}`} aria-hidden /> {line.text} <span aria-hidden>↓</span>
    </a>
  );
}

/** One line for the machine: "ready · restored 2462 ms · Alpine i386 · 128 MB". */
function machineSummary(rt: FlyauxRuntime, status: string): string {
  const d = rt.boot.machine?.detail;
  const start =
    d?.restoreMs != null
      ? `restored ${d.restoreMs} ms`
      : d?.bootMs != null
        ? `booted ${d.bootMs} ms`
        : d?.image.bytesTotal
          ? `image ${kb(d.image.bytesFetched)} of ${kb(d.image.bytesTotal)}`
          : null;
  return [status, start, "Alpine i386", d ? `${Math.round(d.memoryBytes / 2 ** 20)} MB` : null].filter(Boolean).join(" · ");
}

type StepTone = Tone | "cached";

/** "On this device": the Inbash side of Flyaux, styled as the docs' ledger. */
export function DevicePanel({ rt, shown }: { rt: FlyauxRuntime; shown: number }) {
  const d = rt.boot.machine?.detail;
  const line = machineLine(rt);
  const g = rt.entry?.value;
  const cached = rt.run?.via === "cache";
  const entryKey = rt.keys.find((k) => k.key === rt.entry?.key);
  const ttl = useCountdown(rt.entry?.expiresAt ?? null);
  const step = (ok: boolean): StepTone =>
    ok ? (cached ? "cached" : "done") : rt.run?.phase === "running" ? "running" : rt.run?.phase === "failed" ? "failed" : "idle";
  // On a cache hit the guest steps did not run: say "cached", never show the cold timings as if they were fresh.
  const ms = (n: number | null) => (!g ? "" : cached ? "cached" : n == null ? "" : `${n} ms`);

  const pipeline: readonly [string, StepTone, string, string][] = [
    ["fetch", step(!!g), g ? `${g.rawRows} seller rows · /api/search + /api/fx` : "inbash fetch, this origin only", ms(g?.guest.ms.fetch ?? null)],
    ["dedup", step(!!g), g ? `${g.rawRows} → ${g.count} flights · jq, with FX + sort` : "same carrier + flight + time", ms(g?.guest.ms.reconcile ?? null)],
    ["FX", step(!!g), g ? `${g.currencies} currencies → ${g.currency} · jq` : "rates from /api/fx", ms(null)],
    ["sort", step(!!g), g ? "cheapest, fastest, earliest · jq" : "three orders, computed once", ms(null)],
    ["filter", step(!!g), g ? `prices per filter · sqlite3 · ${shown} shown` : "sqlite3 prices per filter", ms(g?.guest.ms.facets ?? null)],
    [
      "cache",
      g ? "done" : step(false),
      g ? `${cached ? "hit" : "stored"} · ${entryKey ? kb(entryKey.bytes) : "…"} · expires in ${ttl ?? RESULT_TTL_S} s` : `store "flights", ${RESULT_TTL_S} s`,
      g && cached && rt.run?.ms != null ? `${rt.run.ms} ms` : "",
    ],
  ];

  return (
    <section
      className="device"
      aria-labelledby="device-h"
      data-phase={d?.phase ?? "none"}
      data-boot-ms={d?.bootMs ?? ""}
      data-restore-ms={d?.restoreMs ?? ""}
      data-ready={rt.ready ? "true" : "false"}
      data-via={rt.run?.via ?? ""}
    >
      <header className="device-head">
        <h2 id="device-h">On this device</h2>
        <span className={`chip chip-${line.tone}`}>
          <i aria-hidden /> {line.text}
        </span>
      </header>
      <p className="device-note" title="The server only hands out sample fares; merging, currency maths, sorting and caching run here.">Search runs on Linux, inside this tab.</p>
      <p className="device-machine" title={`${machineSummary(rt, d ? d.phase : "not started")} · sh, jq, sqlite3${g ? ` · ${g.guest.host}` : ""}`}>
        {machineSummary(rt, d ? d.phase : "not started")}
      </p>
      {rt.boot.error || rt.setupError || rt.run?.error ? (
        <p className="device-err" title={rt.boot.error instanceof Error ? rt.boot.error.stack : undefined}>{rt.boot.error ? `boot: ${rt.boot.error instanceof Error ? rt.boot.error.message : String(rt.boot.error)}` : (rt.setupError ?? rt.run?.error)}</p>
      ) : null}

      <InbashProvider runtime={rt.runtime}>
        <h3>Ledger</h3>
        <div className="ledger-box">
          {rt.runtime ? (
            <EventLog filter={{ types: [...LEDGER_TYPES] }} limit={80}>
              {(e) => <LedgerRow e={e} />}
            </EventLog>
          ) : (
            <p className="empty">No events yet. The ledger fills as the machine works.</p>
          )}
        </div>

        <h3>Pipeline</h3>
        <ol className="pipe">
          {pipeline.map(([name, tone, text, t]) => (
            <li key={name} data-step={name} data-tone={tone}>
              <span className={`dot dot-${tone}`} aria-hidden />
              <span className="p-name">{name}</span>
              <span className="p-text" title={text}>
                {text}
              </span>
              <span className="p-ms">{t}</span>
            </li>
          ))}
        </ol>

        <h3>Refresh job</h3>
        <dl className="kv">
          <dt>job</dt>
          <dd>
            {FLIGHT_SEARCH_JOB.id} · <code>{FLIGHT_SEARCH_JOB.schedule}</code>
          </dd>
          <dt>state</dt>
          <dd>
            {rt.jobSnapshot ? rt.jobSnapshot.status : "registers when ready"}
            {rt.jobSnapshot?.detail.nextRun ? ` · next ${new Date(rt.jobSnapshot.detail.nextRun).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" })}` : ""}
          </dd>
        </dl>
        {rt.job ? (
          <div className="verbs">
            <ControllerVerbs controller={rt.job} />
          </div>
        ) : null}
      </InbashProvider>

      <h3>Store · flights</h3>
      <table className="ledger">
        <thead>
          <tr>
            <th>key</th>
            <th className="num">size</th>
            <th className="num">rev</th>
          </tr>
        </thead>
        <tbody>
          {rt.keys.length === 0 ? (
            <tr>
              <td colSpan={3} className="empty">
                Nothing stored yet.
              </td>
            </tr>
          ) : (
            rt.keys.map((k) => (
              <tr key={k.key} data-key={k.key}>
                <td className="wrap">{k.key}</td>
                <td className="num">{kb(k.bytes)}</td>
                <td className="num">{k.rev}</td>
              </tr>
            ))
          )}
        </tbody>
      </table>
    </section>
  );
}
