/** In-memory Web Locks and BroadcastChannel: two runtimes in one process stand in for two tabs. */
import type { ChannelApi, LockApi, TabsEnv } from "../../src/runtime/tabs/env.ts";

export function fakeTabsEnv(): TabsEnv & { readonly touched: () => boolean; readonly openChannels: () => number } {
  let used = false;
  const held = new Set<string>();
  const waiting = new Map<string, { run: () => void }[]>();
  const grant = (name: string): void => {
    const next = waiting.get(name)?.shift();
    if (next !== undefined) next.run();
  };
  const locks: LockApi = {
    request: (name, options, callback) => {
      used = true;
      return new Promise((resolve, reject) => {
        const run = (): void => {
          held.add(name);
          Promise.resolve()
            .then(() => callback({ name }))
            .then(resolve, reject)
            .finally(() => {
              held.delete(name);
              grant(name);
            });
        };
        if (!held.has(name)) return run();
        if (options.ifAvailable === true) return void Promise.resolve(callback(null)).then(resolve, reject);
        const entry = { run };
        const queue = waiting.get(name) ?? [];
        queue.push(entry);
        waiting.set(name, queue);
        options.signal?.addEventListener("abort", () => {
          const i = queue.indexOf(entry);
          if (i >= 0) queue.splice(i, 1);
          reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
        });
      });
    },
  };
  const buses = new Map<string, Set<ChannelApi & { closed: boolean }>>();
  const channel = (name: string): ChannelApi => {
    used = true;
    const bus = buses.get(name) ?? new Set();
    buses.set(name, bus);
    const ch: ChannelApi & { closed: boolean } = {
      closed: false,
      onmessage: null,
      postMessage: (message) => {
        const data = structuredClone(message);
        for (const peer of bus) {
          if (peer === ch) continue;
          setTimeout(() => {
            if (!peer.closed) peer.onmessage?.({ data: structuredClone(data) });
          }, 0);
        }
      },
      close: () => {
        ch.closed = true;
        bus.delete(ch);
      },
    };
    bus.add(ch);
    return ch;
  };
  return { locks, channel, touched: () => used, openChannels: () => [...buses.values()].reduce((n, b) => n + b.size, 0) };
}
