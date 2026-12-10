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

/** "On this device": the Inbash side of Flyaux, styled as the docs' ledger. */
export function DevicePanel({ rt, shown }: { rt: FlyauxRuntime; shown: number }) {
  const m = rt.boot.machine;
  const d = m?.detail;
  const line = machineLine(rt);
  const g = rt.entry?.value;
  const cached = rt.run?.via === "cache";
  const entryKey = rt.keys.find((k) => k.key === rt.entry?.key);
  const ttl = useCountdown(rt.entry?.expiresAt ?? null);
  const step = (ok: boolean): Tone => (ok ? "done" : rt.run?.phase === "running" ? "running" : rt.run?.phase === "failed" ? "failed" : "idle");

  const pipeline: readonly [string, Tone, string][] = [
    ["fetch", step(!!g), g ? `${g.rawRows} seller rows · /api/search + /api/fx · ${g.guest.ms.fetch} ms` : "inbash fetch, this origin only"],
    ["dedup", step(!!g), g ? `${g.rawRows} → ${g.count} flights · jq` : "same carrier + flight + time"],
    ["FX", step(!!g), g ? `${g.currencies} currencies → ${g.currency} · ${g.guest.ms.reconcile} ms with dedup` : "rates from /api/fx"],
    ["sort", step(!!g), g ? "cheapest, fastest, earliest · jq" : "three orders, computed once"],
    ["filter", step(!!g), g ? `prices per filter · sqlite3 ${g.guest.ms.facets} ms · ${shown} shown` : "sqlite3 prices per filter"],
    [
      "cache",
      g ? "done" : step(false),
      g ? `${cached ? "hit" : "stored"} · ${entryKey ? kb(entryKey.bytes) : "…"} · expires in ${ttl ?? RESULT_TTL_S} s` : `store "flights", ${RESULT_TTL_S} s`,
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
      <p className="device-note">
        Search runs on a Linux machine inside this tab. The server only hands out sample fares; merging sellers, currency maths, sorting and caching happen here.
      </p>
      {rt.boot.error || rt.setupError || rt.run?.error ? (
        <p className="device-err" title={rt.boot.error instanceof Error ? rt.boot.error.stack : undefined}>{rt.boot.error ? `boot: ${rt.boot.error instanceof Error ? rt.boot.error.message : String(rt.boot.error)}` : (rt.setupError ?? rt.run?.error)}</p>
      ) : null}

      <h3>Machine</h3>
      <dl className="kv">
        <dt>phase</dt>
        <dd>{d ? d.phase : "not started"}</dd>
        <dt>start</dt>
        <dd>
          {d?.restoreMs != null
            ? `restored from snapshot in ${d.restoreMs} ms`
            : d?.bootMs != null
              ? `cold boot in ${d.bootMs} ms`
              : d?.image.bytesTotal
                ? `fetching image ${kb(d.image.bytesFetched)} of ${kb(d.image.bytesTotal)}`
                : "—"}
        </dd>
        <dt>image</dt>
        <dd>Alpine i386 · sh, jq, sqlite3{g ? ` · ${g.guest.host}` : ""}</dd>
        <dt>memory</dt>
        <dd>{d ? `${Math.round(d.memoryBytes / 2 ** 20)} MB` : "—"}</dd>
      </dl>

      <h3>Pipeline</h3>
      <ol className="pipe">
        {pipeline.map(([name, tone, text]) => (
          <li key={name} data-step={name} data-tone={tone}>
            <span className={`dot dot-${tone}`} aria-hidden />
            <span className="p-name">{name}</span>
            <span className="p-text">{text}</span>
          </li>
        ))}
      </ol>

      <InbashProvider runtime={rt.runtime}>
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
