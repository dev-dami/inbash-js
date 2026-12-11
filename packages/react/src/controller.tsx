"use client";
import { availableVerbs } from "@dev-dami/inbash";
import type { AnyController, AnySnapshot, Controller, Kind, Semantics, Snapshot, Verb } from "@dev-dami/inbash";
import { useCallback, useMemo, useSyncExternalStore } from "react";
import type { ReactNode } from "react";

const VERBS: readonly Verb[] = ["start", "pause", "resume", "cancel"];
const noop = (): void => {};

/**
 * Subscribe to one controller: `useSyncExternalStore(c.observe, c.inspect, c.inspect)`.
 *
 * Relies on the controller contract: `inspect()` returns the same object until
 * `rev` changes, so a notification without a real change never re-renders and
 * no extra caching is needed here.
 *
 * Server rendering uses `inspect` as the server snapshot too. A runtime passed
 * in by prop (rather than booted in an effect, which never runs on the server)
 * must therefore be in the same state on the server and on the client at
 * hydration, or React reports a hydration mismatch.
 */
export function useController<K extends Kind>(controller: Controller<K>): Snapshot<K>;
export function useController<K extends Kind>(controller: Controller<K> | null | undefined): Snapshot<K> | undefined;
export function useController<K extends Kind>(controller: Controller<K> | null | undefined): Snapshot<K> | undefined {
  const subscribe = useCallback((onChange: () => void) => (controller ? controller.observe(onChange) : noop), [controller]);
  const getSnapshot = useCallback((): Snapshot<K> | undefined => controller?.inspect(), [controller]);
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
    () => {
      const available = availableVerbs(controller);
      return VERBS.flatMap((verb): VerbControl[] => {
        const label = controller.caps[verb];
        if (label === false) return [];
        const enabled = available.includes(verb);
        return [{ verb, label, enabled, run: (reason) => runVerb(controller, verb, reason) }];
      });
    },
    // `status` is the re-derive trigger: availableVerbs reads the same snapshot.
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
  /** A verb that rejects (e.g. `invalid-transition` after a race) lands here. Default: `reportError`, else `console.error`. */
  readonly onError?: (error: unknown) => void;
}

function reportVerbError(error: unknown): void {
  if (typeof globalThis.reportError === "function") globalThis.reportError(error);
  else console.error(error);
}

const capitalize = (verb: Verb): string => `${verb[0]?.toUpperCase() ?? ""}${verb.slice(1)}`;

/**
 * One button per supported verb, available exactly when the verb is legal now.
 * A button's name is its verb ("Pause"); the kind's meaning ("SIGSTOP") is its
 * `title`, which is also its accessible description. An unavailable button is
 * `aria-disabled` rather than `disabled`, so keyboard focus stays put when its
 * own verb makes it unavailable; clicks on it are ignored.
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
          aria-disabled={!enabled}
          title={label}
          onClick={() => {
            if (!enabled) return;
            run().catch(onError ?? reportVerbError);
          }}
        >
          {capitalize(verb)}
        </button>
      ))}
    </div>
  );
}
