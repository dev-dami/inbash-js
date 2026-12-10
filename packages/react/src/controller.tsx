"use client";
import { TRANSITIONS } from "inbash";
import type { AnyController, AnySnapshot, Controller, Kind, Semantics, Snapshot, Verb } from "inbash";
import { useCallback, useMemo, useRef, useSyncExternalStore } from "react";
import type { ReactNode } from "react";

const VERBS: readonly Verb[] = ["start", "pause", "resume", "cancel"];
const noop = (): void => {};

/**
 * Subscribe to one controller: `useSyncExternalStore(c.observe, c.inspect)`.
 * The returned snapshot changes identity only when `rev` changes, so a
 * notification without a real change never re-renders. On the server the
 * snapshot is the controller's current one (constant until its rev moves).
 */
export function useController<K extends Kind>(controller: Controller<K>): Snapshot<K>;
export function useController<K extends Kind>(controller: Controller<K> | null | undefined): Snapshot<K> | undefined;
export function useController<K extends Kind>(controller: Controller<K> | null | undefined): Snapshot<K> | undefined {
  const last = useRef<Snapshot<K> | undefined>(undefined);
  const subscribe = useCallback((onChange: () => void) => (controller ? controller.observe(onChange) : noop), [controller]);
  const getSnapshot = useCallback((): Snapshot<K> | undefined => {
    if (!controller) return undefined;
    const next = controller.inspect();
    const prev = last.current;
    if (prev !== undefined && prev.id === next.id && prev.rev === next.rev) return prev;
    last.current = next;
    return next;
  }, [controller]);
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

export interface VerbControl {
  readonly verb: Verb;
  /** What the verb means for this kind, e.g. "SIGSTOP" or "halt-cpu". */
  readonly label: Semantics[Kind][Verb];
  /** Supported by `caps` and legal from the current status (`TRANSITIONS`). */
  readonly enabled: boolean;
  readonly run: (reason?: string) => Promise<AnySnapshot>;
}

/** The verbs a controller supports (`caps`), each enabled when `TRANSITIONS` allows it from the current status. */
export function useVerbs(controller: AnyController): readonly VerbControl[] {
  const { status } = useController<Kind>(controller);
  return useMemo(
    () =>
      VERBS.flatMap((verb): VerbControl[] => {
        const label = controller.caps[verb];
        if (label === false) return [];
        const enabled = TRANSITIONS[verb].from.includes(status);
        return [{ verb, label, enabled, run: (reason) => runVerb(controller, verb, reason) }];
      }),
    [controller, status],
  );
}

function runVerb(controller: AnyController, verb: Verb, reason: string | undefined): Promise<AnySnapshot> {
  switch (verb) {
    case "start":
      return controller.start(reason);
    case "pause":
      return controller.pause(reason);
    case "resume":
      return controller.resume(reason);
    case "cancel":
      return controller.cancel(reason);
  }
}

export interface ControllerVerbsProps {
  readonly controller: AnyController;
  /** A verb that rejects (e.g. `invalid-transition` after a race) lands here; otherwise the rejection is unhandled. */
  readonly onError?: (error: unknown) => void;
}

/**
 * One button per supported verb, enabled exactly when the verb is legal now.
 * Headless: `role="group"` with `data-kind` and `data-status`; buttons carry `data-verb`.
 */
export function ControllerVerbs({ controller, onError }: ControllerVerbsProps): ReactNode {
  const snapshot = useController<Kind>(controller);
  const verbs = useVerbs(controller);
  return (
    <div role="group" aria-label={snapshot.label} data-kind={snapshot.kind} data-status={snapshot.status}>
      {verbs.map(({ verb, label, enabled, run }) => (
        <button
          key={verb}
          type="button"
          data-verb={verb}
          disabled={!enabled}
          onClick={() => {
            const done = run();
            if (onError) done.catch(onError);
          }}
        >
          {`${verb[0]?.toUpperCase() ?? ""}${verb.slice(1)} (${label})`}
        </button>
      ))}
    </div>
  );
}
