/**
 * `tabs: "leader"`: one Runtime per tab, one machine per scope.
 *
 * The Runtime a tab gets is a facade over whichever runtime is current:
 *   - the lock holder boots the machine as today (the leader runtime from `makeLeader`),
 *     serves followers on BroadcastChannel `inbash:<scope>` and holds the Web Lock
 *     `inbash:<scope>` until it shuts down;
 *   - every other tab is a follower (./follower.ts) and waits on the same lock. When the
 *     leader's tab closes the lock frees, one follower wins it, boots (snapshot restore,
 *     cron recovery: the normal path), switches `role` to "leader" and announces.
 *
 * Seq never repeats: the new leader rebases above the highest seq this tab ever saw
 * (`seqFloor`) as well as the persisted max, and a clean shutdown flushes the persist
 * chain before it releases the lock (ARCHITECTURE.md §5, I1).
 *
 * Subscriptions made through the facade (`events.subscribe`, `state.subscribe`, the
 * `observe` of exec/cron/net/machine) are re-attached to the new runtime on a switch.
 * Controller handles obtained from a follower are not: they end `failed`/`leader-lost`.
 */
import type { Controller, Snapshot } from "../../core/controller.ts";
import { defaultOnError } from "../../core/events.ts";
import type { BootOptions, Runtime } from "../assemble/types.ts";
import { defaultTabsEnv, type TabsEnv } from "./env.ts";
import { createFollower, type Follower } from "./follower.ts";
import { serveFollowers, type Serving } from "./serve.ts";

/** Names the scope's lock and channel. */
export const tabsName = (scope: string): string => `inbash:${scope}`;

type Tracked = { readonly target: () => object; readonly name: string; readonly args: unknown[]; off: () => void };

const TRACKED = new Set(["observe", "subscribe"]);

export function createTabbed(options: BootOptions, makeLeader: (options: BootOptions) => Runtime): Runtime {
  const onError = defaultOnError;
  const env: TabsEnv = options.tabsEnv ?? defaultTabsEnv();
  const scope = options.scope ?? "default";
  const name = tabsName(scope);
  const tabId = crypto.randomUUID();

  let current: Runtime = makeLeader(options);
  let serving: Serving | null = null;
  let follower: Follower | null = null;
  let release: (() => void) | null = null;
  /** One promise per lock hold: `release` frees the hold made last. */
  const hold = (): Promise<void> => new Promise<void>((resolve) => (release = resolve));
  const released = hold();
  let promoting: Promise<boolean> | null = null;
  const waitLock = new AbortController();
  const tracked = new Set<Tracked>();
  let started: Promise<Snapshot<"machine">> | null = null;
  let closing: Promise<void> | null = null;

  /** A forwarding object: every read goes to the current runtime; observe/subscribe survive a switch. */
  const delegate = <T extends object>(pick: () => T): T => {
    const target = (() => undefined) as unknown as T;
    return new Proxy(target, {
      apply: (_t, thisArg, args) => Reflect.apply(pick() as never, thisArg, args),
      get: (_t, key) => {
        const value = Reflect.get(pick(), key) as unknown;
        if (typeof value !== "function") return value;
        if (typeof key === "string" && TRACKED.has(key)) {
          return (...args: unknown[]) => {
            const entry: Tracked = { target: pick, name: key, args, off: () => undefined };
            entry.off = (Reflect.get(pick(), key) as (...a: unknown[]) => () => void).apply(pick(), args);
            tracked.add(entry);
            return () => {
              tracked.delete(entry);
              entry.off();
            };
          };
        }
        return (value as (...a: unknown[]) => unknown).bind(pick());
      },
    });
  };

  const switchTo = (next: Runtime): void => {
    current = next;
    for (const t of tracked) {
      t.off();
      // A replayed `since` would re-deliver events the old runtime's seqs already covered.
      const args = t.args.map((a) => (typeof a === "object" && a !== null && "since" in a ? { ...(a as object), since: undefined } : a));
      t.off = (Reflect.get(t.target(), t.name) as (...a: unknown[]) => () => void).apply(t.target(), args);
    }
  };

  /** Boot as the leader: the candidate runtime already exists (idle) for the first election. */
  const lead = async (runtime: Runtime): Promise<void> => {
    await runtime.machine.start();
    const channel = env.channel(name);
    serving = serveFollowers(runtime, channel, tabId, onError);
    serving.announce();
  };

  /** True when this tab now leads (a shutdown that raced it still gets the new leader to stop). */
  const promote = async (): Promise<boolean> => {
    const floor = follower?.seq() ?? 0;
    follower?.close("this tab became the leader");
    follower = null;
    const next = makeLeader({ ...options, seqFloor: floor });
    try {
      await lead(next);
    } catch (error) {
      onError(error);
      serving?.close();
      serving = null;
      await next.shutdown().catch(onError);
      return false;
    }
    // Even when a shutdown is waiting on this promotion, `current` must be the new leader so it stops it.
    switchTo(next);
    return true;
  };

  /** Become a follower and wait on the lock: when it comes, this tab leads. */
  const follow = (): void => {
    follower = createFollower({ tabId, channel: env.channel(name), retain: options.events?.retain, onError });
    switchTo(follower.runtime);
    void env.locks
      .request(name, { mode: "exclusive", signal: waitLock.signal }, async () => {
        if (closing !== null) return;
        const mine = hold();
        const run = (promoting = promote());
        if (await run) return void (await mine);
        // A failed boot: give the lock back, rejoin as a follower and try again later.
        if (closing === null) setTimeout(() => closing === null && follow(), 1_000);
      })
      .catch((error: unknown) => {
        if ((error as { name?: string } | null)?.name !== "AbortError") onError(error);
      });
  };

  const start = async (): Promise<Snapshot<"machine">> => {
    const won = await new Promise<boolean>((resolve) => {
      void env.locks
        .request(name, { mode: "exclusive", ifAvailable: true }, async (lock) => {
          resolve(lock !== null);
          if (lock !== null) await released;
        })
        .catch((error: unknown) => {
          onError(error);
          resolve(false);
        });
    });
    if (won) {
      try {
        await lead(current);
      } catch (error) {
        release?.();
        throw error;
      }
      return current.machine.inspect();
    }
    // Follower: the idle candidate never opened anything.
    const candidate = current;
    follow();
    await candidate.shutdown().catch(onError);
    await follower!.connect();
    return current.machine.inspect();
  };

  const machine = new Proxy({} as Controller<"machine">, {
    get: (_t, key) => {
      if (key === "start") return () => (started ??= start());
      const value = Reflect.get(current.machine, key) as unknown;
      if (typeof key === "string" && TRACKED.has(key)) {
        return (...args: unknown[]) => {
          const entry: Tracked = { target: () => current.machine, name: key, args, off: () => undefined };
          entry.off = (value as (...a: unknown[]) => () => void).apply(current.machine, args);
          tracked.add(entry);
          return () => {
            tracked.delete(entry);
            entry.off();
          };
        };
      }
      return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(current.machine) : value;
    },
  });

  const shutdown = (): Promise<void> =>
    (closing ??= (async () => {
      waitLock.abort();
      const running = started;
      // A follower still waiting for a welcome would hold `started` open forever: close it first.
      if (running !== null) follower?.close();
      if (running !== null) await running.catch(() => undefined);
      // Flush first (the runtime's own shutdown drains the persist chain), then release the lock.
      if (promoting !== null) await promoting.catch(() => undefined);
      await current.shutdown().catch(onError);
      serving?.close();
      follower?.close();
      release?.();
    })());

  const facade = {
    get role() {
      return current.role;
    },
    machine,
    state: delegate(() => current.state),
    events: delegate(() => current.events),
    exec: delegate(() => current.exec),
    cron: delegate(() => current.cron),
    store: delegate(() => current.store),
    net: delegate(() => current.net),
    fs: delegate(() => current.fs),
    dispatch: (op) => current.dispatch(op),
    dispatchEnvelope: (e) => current.dispatchEnvelope(e),
    persist: () => current.persist(),
    shutdown,
  } satisfies Runtime;
  return facade;
}
