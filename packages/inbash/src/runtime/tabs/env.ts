/**
 * What the tab layer needs from the platform: Web Locks and BroadcastChannel.
 * Injectable so two runtimes in one process (tests) can stand in for two tabs.
 */
export interface LockApi {
  readonly request: (
    name: string,
    options: { readonly mode?: "exclusive"; readonly ifAvailable?: boolean; readonly signal?: AbortSignal },
    callback: (lock: unknown) => Promise<unknown> | unknown,
  ) => Promise<unknown>;
}

export interface ChannelApi {
  readonly postMessage: (message: unknown) => void;
  onmessage: ((event: { readonly data: unknown }) => void) | null;
  readonly close: () => void;
}

export interface TabsEnv {
  readonly locks: LockApi;
  readonly channel: (name: string) => ChannelApi;
}

/** The platform's Web Locks and BroadcastChannel. */
export function defaultTabsEnv(): TabsEnv {
  const g = globalThis as { navigator?: { locks?: LockApi }; BroadcastChannel?: new (name: string) => ChannelApi };
  const locks = g.navigator?.locks;
  const Channel = g.BroadcastChannel;
  if (locks === undefined || Channel === undefined) throw new Error('tabs: "leader" needs Web Locks and BroadcastChannel; use tabs: "exclusive"');
  return { locks, channel: (name) => new Channel(name) };
}
