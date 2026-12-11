"use client";
import type { Entry, Json, SetOptions, Store } from "@dev-dami/inbash";
import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react";

const getNothing = (): undefined => undefined;

export interface StoreKey<T extends Json> {
  /** "loading" until the first read settles (or the key is already cached), "failed" if it rejected. */
  readonly status: "loading" | "ready" | "failed";
  readonly entry: Entry<T> | undefined;
  readonly set: (value: T, options?: SetOptions) => Promise<Entry<T>>;
}

/**
 * One store key: `useSyncExternalStore(watch(key), peek(key))`, plus a read on
 * mount to fill the store's cache. Re-renders when a write lands on this key.
 */
export function useStoreKey<T extends Json>(store: Store<T>, key: string): StoreKey<T> {
  const subscribe = useCallback((onChange: () => void) => store.watch(key, onChange), [store, key]);
  const getSnapshot = useCallback(() => store.peek(key), [store, key]);
  const entry = useSyncExternalStore(subscribe, getSnapshot, getNothing);

  const [read, setRead] = useState<{ readonly store: Store<T>; readonly key: string; readonly ok: boolean } | null>(null);
  useEffect(() => {
    let live = true;
    store.entry(key).then(
      () => {
        if (live) setRead({ store, key, ok: true });
      },
      () => {
        if (live) setRead({ store, key, ok: false });
      },
    );
    return () => {
      live = false;
    };
  }, [store, key]);

  const settled = read !== null && read.store === store && read.key === key ? read : null;
  const status = entry !== undefined || settled?.ok === true ? "ready" : settled ? "failed" : "loading";
  const set = useCallback((value: T, options?: SetOptions) => store.set(key, value, options), [store, key]);
  return useMemo(() => ({ status, entry, set }), [status, entry, set]);
}
