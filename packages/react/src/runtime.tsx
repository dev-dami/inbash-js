"use client";
import { create } from "inbash";
import type { BootOptions, Runtime, Snapshot } from "inbash";
import { createContext, useContext, useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { useController } from "./controller.tsx";

/**
 * The runtime surface the bindings accept. `runtime.process` is leaving the
 * API (`runtime.exec` becomes the callable namespace), so it is left out here.
 */
export type InbashRuntime = Omit<Runtime, "process">;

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
  /** `machine.start()`; rejects when the boot failed. */
  readonly started: Promise<unknown>;
  refs: number;
  releaseTimer: ReturnType<typeof setTimeout> | undefined;
}

// A runtime is one per scope anyway (the leader lock is per scope), so it is
// owned here, outside React: booting a VM costs seconds and hundreds of MB, and
// React may mount, unmount and remount an effect at will.
const held = new Map<string, Held>();

/** Internal: the scope's runtime, created and started only if none is held. */
function acquireRuntime(options: BootOptions): Held {
  const key = options.scope ?? "default";
  const existing = held.get(key);
  if (existing) {
    clearTimeout(existing.releaseTimer);
    existing.releaseTimer = undefined;
    existing.refs += 1;
    return existing;
  }
  const runtime: InbashRuntime = create(options);
  const entry: Held = {
    key,
    runtime,
    started: runtime.machine.start().catch((reason: unknown) => {
      // Evict a failed boot so the next acquire retries; holders still see the error.
      if (held.get(key) === entry) held.delete(key);
      throw reason;
    }),
    refs: 1,
    releaseTimer: undefined,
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
    if (held.get(entry.key) === entry) held.delete(entry.key);
    void entry.runtime.shutdown();
  }, RELEASE_GRACE_MS);
}

/**
 * Hold the runtime for `options.scope` (default "default") while mounted,
 * creating and starting it only if no component holds it yet. Components with
 * the same scope share one runtime. On unmount the runtime shuts down after a
 * 1 s grace delay unless something re-acquires it, so StrictMode's mount,
 * unmount, mount boots exactly once. A boot that rejects is evicted, so the
 * next mount retries. `options` is read once, at mount; `null` holds nothing.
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
