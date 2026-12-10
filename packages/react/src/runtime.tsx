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
  /** null until the effect has created it (always null on the server). */
  readonly runtime: InbashRuntime | null;
  /** The machine controller's snapshot: `detail.phase`, `detail.image.bytesFetched/bytesTotal`, `detail.role`. */
  readonly machine: Snapshot<"machine"> | undefined;
  /** Set when `machine.start()` rejected. */
  readonly error: unknown;
}

/**
 * Create a runtime on mount (client only), start its machine, shut it down on
 * unmount. `options` is read once, at mount; `null` boots nothing. StrictMode's
 * mount, unmount, mount shuts the first runtime down and keeps the second.
 */
export function useBoot(options: BootOptions | null): Boot {
  const initial = useRef(options);
  const enabled = options !== null;
  const [runtime, setRuntime] = useState<InbashRuntime | null>(null);
  const [error, setError] = useState<unknown>(undefined);
  useEffect(() => {
    if (!enabled) return;
    let live = true;
    const created: InbashRuntime = create(initial.current ?? {});
    setRuntime(created);
    setError(undefined);
    created.machine.start().catch((reason: unknown) => {
      if (live) setError(reason);
    });
    return () => {
      live = false;
      setRuntime((current) => (current === created ? null : current));
      void created.shutdown();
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
