"use client";
/**
 * The ONE place Flyaux touches Inbash. Everything else in the page reads
 * `useFlyauxRuntime()` and renders what it says.
 *
 * Boot: a persistent Inbash machine (Alpine i386 in v86, SQLite on OPFS) whose
 * guest may reach only this page's origin. Once the machine is ready the page
 * writes the guest scripts into /app, stores its origin and registers the
 * `flight-search` cron job.
 *
 * Search: if `runtime.store("flights")` holds an unexpired result for the query
 * (TTL 300 s) it is used as is; otherwise the page runs `sh /app/search.sh` in
 * the guest, which fetches, dedups, converts, sorts and writes the result to the
 * store. The page renders what the store holds; it never recomputes the list.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { useBoot, useController } from "@dev-dami/inbash-react";
import type { Boot } from "@dev-dami/inbash-react";
import { sh, v86Driver, withOptions } from "@dev-dami/inbash";
import type { BootOptions, Job, JobInput, Json, Runtime, Snapshot, Store } from "@dev-dami/inbash";
import { GUEST_SCRIPTS } from "./guest-scripts.gen.ts";
import { asGuest, searchKey, type GuestEntry } from "./guest-result.ts";
import type { Query } from "./types.ts";


export const STORE_NS = "flights";

export const RESULT_TTL_S = 300;

/** The spec's job, with `sh` instead of `node` (node is too heavy for the i386 guest). */
export const FLIGHT_SEARCH_JOB = {
  id: "flight-search",
  schedule: "*/5 * * * *",
  command: sh`sh /app/refresh.sh`,
  catchUp: true,
} as const satisfies JobInput;

/**
 * What the search script may reach as an agent process (§11): the `flights` namespace and
 * this page's origin (the guest allowlist is `self` too). Used for each search exec and
 * each cron fire.
 */
export const searchGrants = (): NonNullable<JobInput["grants"]> => ({ store: [STORE_NS], net: [location.origin] });

const BOOT: BootOptions = {
  storage: "persistent",
  scope: "flyaux",
  image: { url: "/inbash/manifest.json" },
  kernel: v86Driver({ wasmUrl: "/inbash/v86.wasm" }),
  sqliteWasmUrl: "/inbash/sqlite3.wasm",
  // Host requests: this origin. Guest `inbash fetch`: this origin only.
  net: { allow: ["self"], guest: ["self"] },
};

/** One search, as the page saw it run. */
export interface Run {
  readonly key: string;
  readonly phase: "waiting" | "running" | "done" | "failed";
  /** "guest": search.sh ran; "cache": the store already held an unexpired result. */
  readonly via: "guest" | "cache" | null;
  readonly ms: number | null;
  readonly summary: string | null;
  readonly error: string | null;
}

export interface KeyInfo {
  readonly key: string;
  readonly bytes: number;
  readonly expiresAt: number | null;
  readonly rev: number;
}

/**
 * A ledger line the page writes for its own store reads. The runtime emits no
 * event for a host-side store read (reads go straight to the db), so the page
 * logs its cache check itself, labelled source "app". `afterSeq` is the runtime
 * seq at read time, so the line sorts after the events that preceded it.
 */
export interface AppLedgerEntry {
  readonly id: string;
  readonly afterSeq: number;
  readonly source: "app";
  readonly type: "store.read";
  readonly key: string;
  readonly hit: boolean;
  readonly ms: number;
}

export interface FlyauxRuntime {
  readonly boot: Boot;
  readonly runtime: Runtime | null;
  /** Setup after boot: guest scripts written, origin stored, job registered. */
  readonly setup: "waiting" | "running" | "done" | "failed";
  readonly setupError: string | null;
  readonly ready: boolean;
  readonly job: Job | null;
  readonly jobSnapshot: Snapshot<"job"> | undefined;
  readonly run: Run | null;
  /** The store entry for the current query, as the guest wrote it. */
  readonly entry: GuestEntry | undefined;
  readonly keys: readonly KeyInfo[];
  /** The page's own store reads (cache checks), for the ledger. */
  readonly appLedger: readonly AppLedgerEntry[];
}

function message(error: unknown): string {
  if (error instanceof Error) {
    const stderr = (error as { result?: { stderr?: string } }).result?.stderr?.trim();
    return stderr ? `${error.message}: ${stderr.split("\n").pop()}` : error.message;
  }
  return String(error);
}

const bytes = (value: Json): number => new TextEncoder().encode(JSON.stringify(value)).length;

/** One exec that writes every guest script into /app (values are single-quoted by `sh`). */
function installCommand() {
  const s = GUEST_SCRIPTS;
  return sh`mkdir -p /app && printf %s ${s["search.sh"]!} > /app/search.sh && printf %s ${s["refresh.sh"]!} > /app/refresh.sh && printf %s ${s["reconcile.jq"]!} > /app/reconcile.jq && printf %s ${s["facets.sql"]!} > /app/facets.sql && chmod +x /app/*.sh && wc -c /app/* | tail -n 1`;
}

export function useFlyauxRuntime(query: Query): FlyauxRuntime {
  const boot = useBoot(BOOT);
  const runtime = boot.runtime;
  const machineReady = boot.machine?.detail.phase === "ready";
  const [setup, setSetup] = useState<FlyauxRuntime["setup"]>("waiting");
  const [setupError, setSetupError] = useState<string | null>(null);
  const [job, setJob] = useState<Job | null>(null);
  const [run, setRun] = useState<Run | null>(null);
  const [entry, setEntry] = useState<GuestEntry | undefined>(undefined);
  const [keys, setKeys] = useState<readonly KeyInfo[]>([]);
  const [appLedger, setAppLedger] = useState<readonly AppLedgerEntry[]>([]);
  // Follow the query prop by value: a new object with the same key is the same search.
  const wantedKey = searchKey(query);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const wanted = useMemo<Query>(() => query, [wantedKey]);
  const store = useMemo<Store | null>(() => (runtime ? runtime.store(STORE_NS) : null), [runtime]);
  const ready = setup === "done" && store !== null;

  // The runtime as `window.__flyaux`, for the Playwright e2e only (it seeds the store and
  // runs the cron job). Test builds set NEXT_PUBLIC_FLYAUX_E2E=1; a production build
  // exposes no runtime on window.
  useEffect(() => {
    if (runtime && process.env.NEXT_PUBLIC_FLYAUX_E2E === "1") (window as { __flyaux?: Runtime }).__flyaux = runtime;
  }, [runtime]);

  // Setup once per runtime, after the machine is ready.
  const setupFor = useRef<Runtime | null>(null);
  useEffect(() => {
    if (!runtime || !machineReady || setupFor.current === runtime) return;
    setupFor.current = runtime;
    setSetup("running");
    (async () => {
      // Writes /app as root: trusted setup code.
      await runtime.exec(installCommand(), { label: "install /app guest scripts", trust: "app" });
      await runtime.store(STORE_NS).set("origin", location.origin);
      const registered = await runtime.cron.register({ ...FLIGHT_SEARCH_JOB, grants: searchGrants() });
      setJob(registered);
      setSetup("done");
    })().catch((error: unknown) => {
      setSetupError(message(error));
      setSetup("failed");
    });
  }, [runtime, machineReady]);

  // Run (or serve from cache) the wanted query once ready.
  const runFor = useRef<string | null>(null);
  useEffect(() => {
    if (!ready || !runtime || !store) return;
    const key = searchKey(wanted);
    if (runFor.current === key) return;
    runFor.current = key;
    const t0 = performance.now();
    setRun({ key, phase: "running", via: null, ms: null, summary: null, error: null });
    (async () => {
      // A value of another schema version (or unreadable) is a miss: search.sh re-runs and overwrites it.
      const cached = asGuest(await store.entry(key));
      const hit = !!cached && (cached.expiresAt === null || cached.expiresAt > Date.now());
      const readMs = Math.round(performance.now() - t0);
      const afterSeq = runtime.events.seq();
      setAppLedger((log) => [...log.slice(-39), { id: `${afterSeq}-${log.length}-${key}`, afterSeq, source: "app", type: "store.read", key, hit, ms: readMs }]);
      if (hit) {
        setEntry(cached);
        setRun({ key, phase: "done", via: "cache", ms: readMs, summary: null, error: null });
        return;
      }
      const cmd = withOptions(sh`sh /app/search.sh ${wanted.from} ${wanted.to} ${wanted.date} ${wanted.currency}`, {
        env: { FLYAUX_ORIGIN: location.origin },
      });
      const result = await runtime.exec(cmd, { label: `search ${wanted.from}-${wanted.to}`, timeoutMs: 120_000, grants: searchGrants() });
      const fresh = await store.entry(key);
      if (runFor.current === key) setEntry(asGuest(fresh));
      setRun({ key, phase: "done", via: "guest", ms: Math.round(performance.now() - t0), summary: result.stdout.trim(), error: null });
    })().catch((error: unknown) => {
      runFor.current = null;
      setRun({ key, phase: "failed", via: "guest", ms: Math.round(performance.now() - t0), summary: null, error: message(error) });
    });
  }, [ready, runtime, store, wanted]);

  // Follow the current key: a cron refresh rewrites it in the guest.
  useEffect(() => {
    if (!store) return;
    const key = searchKey(wanted);
    return store.watch(key, (next) => {
      const valid = asGuest(next);
      if (valid) setEntry(valid);
    });
  }, [store, wanted]);

  // Store keys with sizes, re-listed on every write.
  useEffect(() => {
    if (!runtime || !store || !ready) return;
    let live = true;
    const relist = (): void => {
      store
        .list()
        .then((entries) => {
          if (live) setKeys(entries.map((e) => ({ key: e.key, bytes: bytes(e.value), expiresAt: e.expiresAt, rev: e.rev })));
        })
        .catch(() => undefined);
    };
    relist();
    const stop = runtime.events.subscribe(relist, { since: runtime.events.seq(), filter: { types: ["store.written"] } });
    return () => {
      live = false;
      stop();
    };
  }, [runtime, store, ready]);

  const jobSnapshot = useController(job);
  const current = entry && entry.key === searchKey(wanted) ? entry : undefined;
  return { boot, runtime, setup, setupError, ready, job, jobSnapshot, run, entry: current, keys, appLedger };
}
