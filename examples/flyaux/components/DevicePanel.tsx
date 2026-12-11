"use client";
import { useEffect, useRef, useState } from "react";
import type { RefObject } from "react";
import { ControllerVerbs, InbashProvider, useEvents } from "@dev-dami/inbash-react";
import type { RuntimeEvent } from "@dev-dami/inbash";
import { FLIGHT_SEARCH_JOB, RESULT_TTL_S } from "@/lib/runtime.ts";
import type { AppLedgerEntry, FlyauxRuntime } from "@/lib/runtime.ts";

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

/** A ledger row: line 1 says what happened; line 2 (optional) names its subject, one line, full text in the title. */
interface Line {
  readonly id: string;
  readonly seq: string;
  readonly src: string;
  readonly type: string;
  readonly what: string;
  readonly subject: string;
  readonly op?: string | undefined;
  readonly origin?: string | undefined;
}

/** Characters that fit the 11px detail column on one line. */
const ONE_LINE = 22;

function eventLine(e: RuntimeEvent): Line {
  const env = e.type === "op.dispatched" ? e.data.envelope : null;
  const base = { id: `e${e.seq}`, seq: String(e.seq).padStart(4, "0"), src: (env ? env.origin : e.source).split(":")[0]!, type: e.type, op: env?.op.op, origin: env?.origin };
  switch (e.type) {
    case "op.dispatched": {
      const op = e.data.envelope.op;
      const subject = op.op === "net.fetch" ? new URL(op.spec.url, "http://x").pathname : op.op === "exec" ? (op.spec.label ?? "") : "key" in op ? String(op.key) : "";
      return { ...base, what: op.op, subject };
    }
    case "process.exited":
      return { ...base, what: `exit ${e.data.exitCode ?? e.data.signal} · ${Math.round(e.data.durationMs)}\u00a0ms`, subject: "" };
    case "request.response":
      return { ...base, what: `${e.data.httpStatus} · ${kb(e.data.bytes)} · ${e.data.cache}`, subject: "" };
    case "store.written":
      return { ...base, what: `${e.data.op} r${e.data.rev}`, subject: e.data.key };
    default:
      return { ...base, what: "", subject: "" };
  }
}

function appLine(a: AppLedgerEntry): Line {
  return { id: `a${a.id}`, seq: "—", src: a.source, type: a.type, what: `get · ${a.hit ? "hit" : "miss"} · ${a.ms}\u00a0ms`, subject: a.key };
}

function LedgerRow({ l }: { l: Line }) {
  const joined = l.subject ? `${l.what} ${l.subject}` : l.what;
  const two = l.subject !== "" && joined.length > ONE_LINE;
  return (
    <li className={two ? "lrow two" : "lrow"} data-op={l.op} data-origin={l.origin} data-src={l.src} data-type={l.type} title={`${l.seq} ${l.src} ${l.type} ${joined}`}>
      <span className="l-seq">{l.seq}</span>
      <span className="l-src">{l.src}</span>
      <span className="l-type">{l.type}</span>
      <span className="l-data">
        <span className="l-what">{two ? l.what : joined}</span>
        {two ? (
          <span className="l-key" title={l.subject}>
            {l.subject}
          </span>
        ) : null}
      </span>
    </li>
  );
}

/** Runtime events and the page's own store reads, newest first, in one list. */
function Ledger({ app }: { app: readonly AppLedgerEntry[] }) {
  const events = useEvents({ filter: { types: [...LEDGER_TYPES] }, limit: 80 });
  const lines: Line[] = [];
  let i = 0;
  for (const e of events) {
    while (i < app.length && app[i]!.afterSeq < e.seq) lines.push(appLine(app[i++]!));
    lines.push(eventLine(e));
  }
  while (i < app.length) lines.push(appLine(app[i++]!));
  return (
    <ol data-inbash="event-log">
      {lines.reverse().map((l) => (
        <LedgerRow key={l.id} l={l} />
      ))}
    </ol>
  );
}

/**
 * The panel is sticky at top 0 and scrolls itself. Before it sticks, the board
 * and notice sit above it, so its height is the viewport minus that space
 * (calc(100vh - 132px) at the top of the page), growing to 100vh once stuck.
 * That keeps the panel's last section (Store) reachable by scrolling the panel
 * at any page scroll. Sets --above on the panel; CSS does the rest.
 */
function usePanelHeight(ref: RefObject<HTMLElement | null>): void {
  useEffect(() => {
    const el = ref.current;
    const layout = el?.parentElement;
    if (!el || !layout) return;
    let frame = 0;
    const update = () => {
      frame = 0;
      el.style.setProperty("--above", `${Math.max(0, Math.round(layout.getBoundingClientRect().top))}px`);
    };
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(update);
    };
    // drop the bottom fade once the panel is scrolled to its end (or has nothing to scroll)
    const edge = () => el.toggleAttribute("data-end", el.scrollHeight - el.scrollTop - el.clientHeight <= 2);
    const observer = new ResizeObserver(edge);
    observer.observe(el);
    for (const child of Array.from(el.children)) observer.observe(child);
    el.addEventListener("scroll", edge, { passive: true });
    edge();
    update();
    addEventListener("scroll", schedule, { passive: true });
    addEventListener("resize", schedule);
    return () => {
      removeEventListener("scroll", schedule);
      removeEventListener("resize", schedule);
      el.removeEventListener("scroll", edge);
      observer.disconnect();
      if (frame) cancelAnimationFrame(frame);
    };
  }, [ref]);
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

/** One line for the machine: "restored 2462 ms · Alpine i386 · 128 MB". The chip carries the status. */
function machineSummary(rt: FlyauxRuntime): string {
  const d = rt.boot.machine?.detail;
  const start =
    d?.restoreMs != null
      ? `restored ${d.restoreMs} ms`
      : d?.bootMs != null
        ? `booted ${d.bootMs} ms`
        : d?.image.bytesTotal
          ? `image ${kb(d.image.bytesFetched)} of ${kb(d.image.bytesTotal)}`
          : null;
  return d ? [start, "Alpine i386", `${Math.round(d.memoryBytes / 2 ** 20)} MB`].filter(Boolean).join(" · ") : "Alpine i386 · not started";
}

type StepTone = Tone | "cached";

/** "On this device": the Inbash side of Flyaux, styled as the docs' ledger. */
export function DevicePanel({ rt, shown }: { rt: FlyauxRuntime; shown: number }) {
  const ref = useRef<HTMLElement>(null);
  usePanelHeight(ref);
  const d = rt.boot.machine?.detail;
  const line = machineLine(rt);
  const g = rt.entry?.value;
  const cached = rt.run?.via === "cache";
  const entryKey = rt.keys.find((k) => k.key === rt.entry?.key);
  const ttl = useCountdown(rt.entry?.expiresAt ?? null);
  const step = (ok: boolean): StepTone =>
    ok ? (cached ? "cached" : "done") : rt.run?.phase === "running" ? "running" : rt.run?.phase === "failed" ? "failed" : "idle";
  // On a cache hit the guest steps did not run: say "cached", never show the cold timings as if they were fresh.
  // Steps with no timing of their own (FX and sort run inside the dedup jq pass) say "—".
  const ms = (n: number | null) => (g && cached ? "cached" : g && n != null ? `${n} ms` : "—");

  // [name, tone, short text (fits the 420px panel on one line), full text for the title, time]
  const pipeline: readonly [string, StepTone, string, string, string][] = [
    g
      ? ["fetch", step(true), `${g.rawRows} rows · /api/search, /api/fx`, `${g.rawRows} seller rows fetched by inbash fetch from /api/search and /api/fx`, ms(g.guest.ms.fetch)]
      : ["fetch", step(false), "inbash fetch, this origin only", "inbash fetch in the guest; this origin only", "—"],
    g
      ? ["dedup", step(true), `${g.rawRows} → ${g.count} flights · jq`, `${g.rawRows} seller rows merged into ${g.count} flights in jq (same carrier, flight and time); FX and sort run in the same pass`, ms(g.guest.ms.reconcile)]
      : ["dedup", step(false), "same carrier + flight + time", "rows with the same carrier, flight and time merge into one flight", "—"],
    g
      ? ["FX", step(true), `${g.currencies} currencies → ${g.currency} · jq`, `${g.currencies} seller currencies converted to ${g.currency} in jq, inside the dedup pass`, ms(null)]
      : ["FX", step(false), "rates from /api/fx", "rates from /api/fx", "—"],
    g
      ? ["sort", step(true), "3 orders · jq", "cheapest, fastest and earliest orders, computed once in jq inside the dedup pass", ms(null)]
      : ["sort", step(false), "three orders, computed once", "cheapest, fastest and earliest orders, computed once", "—"],
    g
      ? ["filter", step(true), `sqlite3 · prices · ${shown} shown`, `cheapest price per filter computed in sqlite3; ${shown} flights shown`, ms(g.guest.ms.facets)]
      : ["filter", step(false), "sqlite3 prices per filter", "cheapest price per filter, computed in sqlite3", "—"],
    g
      ? [
          "cache",
          "done",
          `${cached ? "hit" : "stored"} · ${entryKey ? kb(entryKey.bytes) : "…"} · ttl ${ttl ?? RESULT_TTL_S} s`,
          `${cached ? "read from" : "written to"} store "flights" · ${entryKey ? kb(entryKey.bytes) : "size pending"} · expires in ${ttl ?? RESULT_TTL_S} s`,
          cached && rt.run?.ms != null ? `${rt.run.ms} ms` : "—",
        ]
      : ["cache", step(false), `store "flights", ${RESULT_TTL_S} s`, `results kept in store "flights" for ${RESULT_TTL_S} s`, "—"],
  ];

  return (
    <section
      ref={ref}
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
      <p className="device-machine" title={`${machineSummary(rt)} · sh, jq, sqlite3${g ? ` · ${g.guest.host}` : ""}`}>
        {machineSummary(rt)}
      </p>
      {rt.boot.error || rt.setupError || rt.run?.error ? (
        <p className="device-err" title={rt.boot.error instanceof Error ? rt.boot.error.stack : undefined}>{rt.boot.error ? `boot: ${rt.boot.error instanceof Error ? rt.boot.error.message : String(rt.boot.error)}` : (rt.setupError ?? rt.run?.error)}</p>
      ) : null}

      <InbashProvider runtime={rt.runtime}>
        <h3>Ledger</h3>
        <div className="ledger-box">
          {rt.runtime ? (
            <Ledger app={rt.appLedger} />
          ) : (
            <p className="empty">No events yet. The ledger fills as the machine works.</p>
          )}
        </div>

        <h3>Pipeline</h3>
        <ol className="pipe">
          {pipeline.map(([name, tone, text, full, t]) => (
            <li key={name} data-step={name} data-tone={tone} title={`${name}: ${full}${t === "—" ? "" : ` · ${t}`}`}>
              <span className={`dot dot-${tone}`} aria-hidden />
              <span className="p-name">{name}</span>
              <span className="p-text" title={full}>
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
