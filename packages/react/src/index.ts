"use client";
/**
 * @dev-dami/inbash-react: hooks over useSyncExternalStore, plus headless components.
 *
 * Every hook subscribes to exactly one thing: a controller's `observe`, a
 * store key's `watch`, or the EventStream. Snapshots are referentially stable,
 * so re-renders happen only on real changes. Nothing touches `window` at import
 * time; a runtime is only created inside an effect, so server rendering shows
 * the provider's fallback.
 *
 * Headless components render semantic markup with data attributes
 * (data-kind, data-status, data-verb, data-type, data-stream) and no styles.
 */
export { useController, useVerbs, ControllerVerbs } from "./controller.tsx";
export type { ControllerVerbsProps, VerbControl } from "./controller.tsx";
export { InbashProvider, useRuntime, useBoot, useMachine } from "./runtime.tsx";
export type { Boot, InbashProviderProps, InbashRuntime } from "./runtime.tsx";
export { useEvents, EventLog, ProcessOutput } from "./events.tsx";
export type { EventLogProps, EventsOptions, ProcessOutputProps } from "./events.tsx";
export { useStoreKey } from "./store.ts";
export type { StoreKey } from "./store.ts";
