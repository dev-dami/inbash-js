"use client";
import { create } from "@dev-dami/inbash";
import type { BootOptions, Runtime, Snapshot } from "@dev-dami/inbash";
import { createContext, useContext, useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { useController } from "./controller.tsx";

/** The runtime surface the bindings accept: inbash's `Runtime`. */
export type InbashRuntime = Runtime;

const RuntimeContext = createContext<InbashRuntime | undefined>(undefined);

export interface Boot {
  /** null until the effect has acquired it (always null on the server). */
  readonly runtime: InbashRuntime | null;
  /** The machine controller's snapshot: `detail.phase`, `detail.image.bytesFetched/bytesTotal`, `detail.role`. */
  readonly machine: Snapshot<"machine"> | undefined;
  /** Set when `machine.start()` rejected. */
  readonly error: unknown;
}

/** How long a runtime with no holders survives, so StrictMode and quick remounts reuse it. */
const RELEASE_GRACE_MS = 1000;

interface Held {
  readonly key: string;
  readonly runtime: InbashRuntime;
  readonly options: BootOptions;
  /** `machine.start()`; rejects when the boot failed. */
  readonly started: Promise<unknown>;
  refs: number;
  releaseTimer: ReturnType<typeof setTimeout> | undefined;
  /** Set once the release timer fired: settles when `runtime.shutdown()` has. */
  shuttingDown: Promise<void> | undefined;
}

// A runtime is one per scope anyway (the leader lock is per scope), so it is
// owned here, outside React: booting a VM costs seconds and hundreds of MB, and
// React may mount, unmount and remount an effect at will.
const held = new Map<string, Held>();

function report(reason: unknown): void {
  console.error("inbash: runtime shutdown failed", reason);
}

function sameOptions(a: BootOptions, b: BootOptions): boolean {
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  for (const key of new Set([...Object.keys(left), ...Object.keys(right)])) {
    if (!Object.is(left[key], right[key])) return false;
  }
  return true;
}

// Bundlers inline `process.env.NODE_ENV` only as this literal expression; keep it verbatim.
declare const process: { readonly env: { readonly NODE_ENV?: string } } | undefined;

function isDev(): boolean {
  return typeof process !== "undefined" && process.env.NODE_ENV !== "production";
}

/** Internal: the scope's runtime, created and started only if none is held. */
function acquireRuntime(options: BootOptions): Held {
  const key = options.scope ?? "default";
  const existing = held.get(key);
  if (existing && existing.shuttingDown === undefined) {
    if (isDev() && !sameOptions(existing.options, options)) {
      console.warn(`inbash: scope "${key}" is already held with different options; the first holder's options win.`);
    }
    clearTimeout(existing.releaseTimer);
    existing.releaseTimer = undefined;
    existing.refs += 1;
    return existing;
  }
  // A shutting-down predecessor must settle before this scope boots again: never two live runtimes per scope.
  const predecessor = existing?.shuttingDown;
  const runtime: InbashRuntime = create(options);
  const start = (): Promise<unknown> => runtime.machine.start();
  const entry: Held = {
    key,
    runtime,
    options,
    started: (predecessor ? predecessor.then(start) : start()).catch((reason: unknown) => {
      // Evict a failed boot so the next acquire retries; holders still see the error.
      if (held.get(key) === entry) held.delete(key);
      throw reason;
    }),
    refs: 1,
    releaseTimer: undefined,
    shuttingDown: undefined,
  };
  // Holders attach their own handlers; this keeps a failure with no holder left from going unhandled.
  entry.started.catch(() => {});
  held.set(key, entry);
  return entry;
}

/** Internal: drop one hold; shut the runtime down if nobody re-acquires it within the grace delay. */
function releaseRuntime(entry: Held): void {
  entry.refs -= 1;
  if (entry.refs > 0) return;
  clearTimeout(entry.releaseTimer);
  entry.releaseTimer = setTimeout(() => {
    entry.releaseTimer = undefined;
    if (entry.refs > 0) return;
    // Keep the entry in `held` until shutdown settles so a re-acquire can wait for it.
    // The executor runs shutdown synchronously, and a sync throw is reported too.
    entry.shuttingDown = new Promise<void>((resolve) => resolve(entry.runtime.shutdown()))
      .catch(report)
      .finally(() => {
        if (held.get(entry.key) === entry) held.delete(entry.key);
      });
  }, RELEASE_GRACE_MS);
}

/**
 * Forget every held runtime and cancel pending release timers. For tests only.
 * @internal
 */
export function __resetRuntimes(): void {
  for (const entry of held.values()) clearTimeout(entry.releaseTimer);
  held.clear();
}

/**
 * Hold the runtime for `options.scope` (default "default") while mounted,
 * creating and starting it only if no component holds it yet. Components with
 * the same scope share one runtime. On unmount the runtime shuts down after a
 * 1 s grace delay unless something re-acquires it, so StrictMode's mount,
 * unmount, mount boots exactly once. A boot that rejects is evicted, so the
 * next mount retries. `options` is read once, at mount; `null` holds nothing.
 * First holder wins: acquiring a held scope with different options ignores the
 * new ones (a dev-only `console.warn` flags it). Re-acquiring a scope whose
 * runtime is still shutting down boots a new one only after that shutdown settles.
 */
export function useBoot(options: BootOptions | null): Boot {
  const initial = useRef(options);
  const enabled = options !== null;
  const [runtime, setRuntime] = useState<InbashRuntime | null>(null);
  const [error, setError] = useState<unknown>(undefined);
  useEffect(() => {
    if (!enabled) return;
    let live = true;
    const entry = acquireRuntime(initial.current ?? {});
    setRuntime(entry.runtime);
    setError(undefined);
    entry.started.catch((reason: unknown) => {
      if (live) setError(reason);
    });
    return () => {
      live = false;
      setRuntime((current) => (current === entry.runtime ? null : current));
      releaseRuntime(entry);
    };
  }, [enabled]);
  const machine = useController(runtime?.machine);
  return { runtime, machine, error };
}

export interface InbashProviderProps {
  /** A runtime you created, or null to render `fallback`. Omit it to boot one with `options` on mount. */
  readonly runtime?: InbashRuntime | null;
  readonly options?: BootOptions;
  /** Rendered while there is no runtime: on the server, before the boot effect, or with `runtime={null}`. */
  readonly fallback?: ReactNode;
  readonly children?: ReactNode;
}

export function InbashProvider({ runtime, options, fallback = null, children }: InbashProviderProps): ReactNode {
  const booted = useBoot(runtime === undefined ? (options ?? {}) : null);
  const value = runtime === undefined ? booted.runtime : runtime;
  if (value === null) return fallback;
  return <RuntimeContext value={value}>{children}</RuntimeContext>;
}

/** The runtime from the nearest InbashProvider. Throws outside one. */
export function useRuntime(): InbashRuntime {
  const runtime = useContext(RuntimeContext);
  if (runtime === undefined) throw new Error("useRuntime: no <InbashProvider> above this component");
  return runtime;
}

/** The machine (boot) controller's snapshot from the nearest provider. */
export function useMachine(): Snapshot<"machine"> {
  return useController(useRuntime().machine);
}
