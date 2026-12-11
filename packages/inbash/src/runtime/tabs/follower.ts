/**
 * A follower tab's Runtime: no machine, no OPFS, no SQLite, no cron clock. Every call is
 * an OpEnvelope (or a named read) posted to the leader; the leader's event stream and
 * controller snapshots are mirrored here under the leader's own seqs.
 *
 * Controllers are proxies with the one controller contract (start/pause/resume/cancel/
 * inspect/observe); verbs go through the `control` op. Differences, all documented in
 * docs/browser-limits.mdx: `exec(..., {start:false})` and `cron.report`, `fs.watch` are
 * unsupported; a Process's `id` is `process:pending-...` until the leader has answered;
 * `machine.cancel()` leaves the scope (this tab only), it never shuts the leader down.
 */
import { CommandError, toCommand } from "../../core/command.ts";
import { ControllerError, isTerminal } from "../../core/controller.ts";
import type { AnyController, AnySnapshot, Controller, ControllerId, Kind, Listener, SerializedError, Signal, Snapshot, Unsubscribe, Verb } from "../../core/controller.ts";
import { createEventLog, type EventFilter, type RuntimeEvent } from "../../core/events.ts";
import { envelope, type ExecSpec, type Json, type JobSpec, type Op, type OpEnvelope, type OpResult, type RequestSpec } from "../../core/ops.ts";
import type { RuntimeSnapshot, RuntimeState } from "../../core/state.ts";
import type { Runtime } from "../assemble/types.ts";
import type { CronController, Job } from "../cron.ts";
import { FsError, type FsApi } from "../fs.ts";
import { NetError, type NetController, type NetPolicy, type NetResponseData, type Request } from "../network.ts";
import { toResponse } from "../net/request.ts";
import { ExecError, type ExecController, type ExecResult, type Process } from "../process.ts";
import { StoreError, type Entry as StoreEntry, type Store, type StoreController } from "../storage.ts";
import type { ChannelApi } from "./env.ts";
import { isMessage, type Entry, type Message, type Wire } from "./protocol.ts";

export interface FollowerOptions {
  readonly tabId: string;
  readonly channel: ChannelApi;
  readonly retain?: number | undefined;
  readonly onError: (error: unknown) => void;
  /** Resend `hello` this often until a leader answers. */
  readonly helloMs?: number;
  /** Reject a relayed call with `leader-lost` after this long without a reply (default 30000). */
  readonly relayTimeoutMs?: number;
}

export interface Follower {
  readonly runtime: Runtime;
  /** Resolves when a leader has sent its welcome. */
  readonly connect: () => Promise<void>;
  /** The highest leader seq mirrored here: a new leader never goes below it. */
  readonly seq: () => number;
  /** Fail in-flight work with `leader-lost` and close the channel. */
  readonly close: (reason?: string) => void;
}

interface Slot {
  snapshot: AnySnapshot;
  readonly caps: Entry["caps"];
  readonly observers: Set<Listener<AnySnapshot>>;
}

interface Waiter {
  readonly call: Extract<Message, { t: "call" }>["call"];
  readonly timer: ReturnType<typeof setTimeout>;
  readonly resolve: (reply: Extract<Message, { t: "reply" }>) => void;
  readonly reject: (error: unknown) => void;
}

/** Safe to post again to a new leader: the leader dedupes by envelope id. */
const resendable = (c: Waiter["call"]): boolean => c.k === "dispatch" || (c.k === "rpc" && c.name === "store.write");

const lost = (target: ControllerId, message = "the leader tab went away"): ControllerError => new ControllerError("leader-lost", target, message);

function revive(error: SerializedError, result?: ExecResult): Error {
  const { name, code, message } = error;
  if (result !== undefined) return new ExecError("process:remote" as ControllerId<"process">, result);
  if (name === "ControllerError") return new ControllerError(code as never, "machine:main", message);
  if (name === "StoreError") return new StoreError(code as never, message);
  if (name === "FsError") return new FsError(code, message);
  if (name === "NetError") return new NetError(code as never, message);
  if (name === "CommandError") return new CommandError(code as never, message);
  return Object.assign(new Error(message), { name, code });
}

export function createFollower(options: FollowerOptions): Follower {
  const { tabId, channel, onError } = options;
  const log = createEventLog(options.retain ?? 5_000, { onError });
  const slots = new Map<ControllerId, Slot>();
  const proxies = new Map<ControllerId, AnyController>();
  const listeners = new Set<Listener<RuntimeSnapshot>>();
  const waiters = new Map<string, Waiter>();
  let leader: string | null = null;
  let policy: NetPolicy = { allow: [] };
  let view: RuntimeSnapshot | null = null;
  let dirty = false;
  let closed = false;
  let seq = 0;
  let settle: (() => void) | null = null;
  let connected = new Promise<void>((resolve) => (settle = resolve));
  let hello: ReturnType<typeof setInterval> | undefined;

  // ---- mirror -------------------------------------------------------------
  const snapshotView = (): RuntimeSnapshot =>
    (view ??= Object.freeze({ seq, controllers: new Map([...slots].map(([id, s]) => [id, s.snapshot])) as ReadonlyMap<ControllerId, AnySnapshot> }));

  const notify = (): void => {
    if (!dirty) return;
    dirty = false;
    view = null;
    const now = snapshotView();
    for (const l of [...listeners]) safely(l, now);
  };
  const safely = <T>(listener: Listener<T>, value: T): void => {
    try {
      listener(value);
    } catch (error) {
      onError(error);
    }
  };

  const apply = (e: Entry): void => {
    const id = e.snapshot.id;
    const slot = slots.get(id);
    if (slot === undefined) slots.set(id, { snapshot: e.snapshot, caps: e.caps, observers: new Set() });
    else if (e.snapshot.rev > slot.snapshot.rev) {
      slot.snapshot = e.snapshot;
      for (const o of [...slot.observers]) safely(o, e.snapshot);
    } else return;
    dirty = true;
  };

  const post = (m: Message, cid: string): void => {
    try {
      channel.postMessage(m);
    } catch (error) {
      const w = waiters.get(cid);
      waiters.delete(cid);
      if (w !== undefined) {
        clearTimeout(w.timer);
        w.reject(error);
      }
    }
  };

  const resync = (): void => {
    if (!closed) channel.postMessage({ t: "hello", from: tabId } satisfies Message);
  };

  const failLive = (message: string, all = false): void => {
    for (const [id, slot] of slots) {
      if (isTerminal(slot.snapshot.status)) continue;
      const error = serializeLost(id, message);
      slot.snapshot = Object.freeze({ ...slot.snapshot, status: "failed", error, rev: slot.snapshot.rev + 1 }) as AnySnapshot;
      for (const o of [...slot.observers]) safely(o, slot.snapshot);
      dirty = true;
    }
    for (const [cid, w] of [...waiters]) {
      if (!all && resendable(w.call)) continue;
      waiters.delete(cid);
      clearTimeout(w.timer);
      w.reject(lost("machine:main", message));
    }
    notify();
  };

  const onMessage = (m: Message): void => {
    if (m.t === "welcome" && m.to === tabId) {
      const changed = leader !== m.leader;
      if (leader !== null && changed) failLive("the leader tab went away");
      leader = m.leader;
      policy = m.policy;
      for (const e of m.controllers) apply(e);
      if (m.seq > seq || (changed && m.seq < seq)) {
        seq = m.seq;
        log.rebase(m.seq);
      }
      notify();
      for (const [cid, w] of [...waiters]) if (resendable(w.call)) post({ t: "call", from: tabId, cid, call: w.call } satisfies Message, cid);
      if (hello !== undefined) clearInterval(hello);
      hello = undefined;
      settle?.();
    } else if (m.t === "events") {
      if (leader !== null && m.leader !== leader) return;
      if (leader === null) return resync();
      for (const { event, entry } of m.batch as readonly Wire[]) {
        if (entry !== undefined) apply(entry);
        if (event.seq <= seq) continue;
        if (seq > 0 && event.seq > seq + 1) resync();
        seq = event.seq;
        log.append([event]);
        log.deliver(event);
      }
      notify();
    } else if (m.t === "leader") {
      if (m.leader !== leader) {
        if (leader !== null) failLive("the leader tab went away");
        leader = null;
        connected = new Promise<void>((resolve) => (settle = resolve));
      }
      resync();
    } else if (m.t === "bye") {
      if (m.leader === leader) {
        failLive("the leader tab closed");
        leader = null;
        connected = new Promise<void>((resolve) => (settle = resolve));
        hello ??= setInterval(resync, options.helloMs ?? 500);
      }
    } else if (m.t === "reply" && m.to === tabId) {
      const w = waiters.get(m.cid);
      if (w === undefined) return;
      waiters.delete(m.cid);
      clearTimeout(w.timer);
      if (m.ok) for (const e of m.entries) apply(e);
      notify();
      w.resolve(m);
    }
  };
  channel.onmessage = (e) => {
    if (isMessage(e.data)) onMessage(e.data);
  };

  const connect = (): Promise<void> => {
    resync();
    hello ??= setInterval(resync, options.helloMs ?? 500);
    return connected;
  };

  const call = async (call: Extract<Message, { t: "call" }>["call"]): Promise<{ value: unknown }> => {
    await connected;
    if (closed) throw lost("machine:main", "this tab left the scope");
    const cid = crypto.randomUUID();
    const reply = await new Promise<Extract<Message, { t: "reply" }>>((resolve, reject) => {
      if (closed) return reject(lost("machine:main", "this tab left the scope"));
      const timer = setTimeout(() => {
        waiters.delete(cid);
        reject(lost("machine:main", "the leader did not answer in time"));
      }, options.relayTimeoutMs ?? 30_000);
      waiters.set(cid, { call, timer, resolve, reject });
      post({ t: "call", from: tabId, cid, call } satisfies Message, cid);
    });
    if (!reply.ok) throw revive(reply.error, reply.result);
    return { value: reply.value };
  };
  const rpc = async <T>(name: string, ...args: unknown[]): Promise<T> => (await call({ k: "rpc", name, args })).value as T;
  const dispatch = async (op: Op, trust?: { trust?: "agent" | "app"; grants?: unknown }): Promise<OpResult> => {
    const env = { ...envelope(op, `tab:${tabId}`), ...(trust ?? {}) } as ReturnType<typeof envelope>;
    const { value } = await call({ k: "dispatch", envelope: env });
    return { envelope: env, target: (value ?? null) as ControllerId | null };
  };
  const control = async (verb: Verb, target: ControllerId, reason?: string): Promise<AnySnapshot> => {
    await dispatch({ op: "control", verb, target, ...(reason === undefined ? {} : { reason }) });
    return slots.get(target)!.snapshot;
  };

  // ---- controller proxies -------------------------------------------------
  const slotOf = (id: ControllerId): Slot => {
    const slot = slots.get(id);
    if (slot === undefined) throw new ControllerError("not-found", id, `${id} is not known to this tab`);
    return slot;
  };
  const base = (id: ControllerId, kind: Kind, caps: Entry["caps"]): Controller<Kind> =>
    ({
      id,
      kind,
      caps,
      start: (reason?: string) => control("start", id, reason),
      pause: (reason?: string) => control("pause", id, reason),
      resume: (reason?: string) => control("resume", id, reason),
      cancel: (reason?: string) => control("cancel", id, reason),
      inspect: () => slotOf(id).snapshot,
      observe: (fn: Listener<AnySnapshot>) => {
        const set = slotOf(id).observers;
        set.add(fn);
        return () => set.delete(fn);
      },
    }) as unknown as Controller<Kind>;

  const outputOf = (id: () => ControllerId | null) => (listener: (stream: "stdout" | "stderr", text: string) => void): Unsubscribe =>
    log.stream.subscribe((e) => {
      if (e.type === "process.output" && e.source === id()) listener(e.data.stream, e.data.text);
    });

  const processProxy = (known: ControllerId<"process"> | null, ready: Promise<ControllerId<"process">> | null): Process => {
    let real = known;
    const pending = `process:pending-${crypto.randomUUID()}` as ControllerId<"process">;
    const id = (): ControllerId<"process"> => real ?? pending;
    const idle = (): Snapshot<"process"> =>
      ({ id: pending, kind: "process", status: "running", rev: 0, seq, since: Date.now(), parent: null, label: "", command: null, error: null, detail: {} }) as unknown as Snapshot<"process">;
    const target = async (): Promise<ControllerId<"process">> => (real ??= await ready!);
    const verb = (v: Verb) => async (reason?: string) => control(v, await target(), reason) as Promise<Snapshot<"process">>;
    const proc = {
      get id() {
        return id();
      },
      kind: "process" as const,
      caps: { start: "spawn", pause: "SIGSTOP", resume: "SIGCONT", cancel: "SIGTERM-then-SIGKILL" },
      start: verb("start"),
      pause: verb("pause"),
      resume: verb("resume"),
      cancel: verb("cancel"),
      inspect: () => (real === null ? idle() : (slotOf(real).snapshot as Snapshot<"process">)),
      observe: (fn: Listener<Snapshot<"process">>): Unsubscribe => {
        let off: Unsubscribe | null = null;
        let gone = false;
        void target().then((rid) => {
          if (!gone) off = base(rid, "process", slotOf(rid).caps).observe(fn as never);
        }, () => undefined);
        return () => {
          gone = true;
          off?.();
        };
      },
      output: outputOf(() => real),
      signal: async (signal: Signal) => {
        await rpc("process.signal", await target(), signal);
        return slotOf(real!).snapshot as Snapshot<"process">;
      },
      then: <A, B>(ok?: ((r: ExecResult) => A | PromiseLike<A>) | null, bad?: ((e: unknown) => B | PromiseLike<B>) | null): Promise<A | B> =>
        target().then((rid) => rpc<ExecResult>("exec.await", rid)).then(ok, bad),
    } as unknown as Process;
    if (known === null) void ready!.then((rid) => (real = rid, proxies.set(rid, proc as unknown as AnyController)), () => undefined);
    return proc;
  };

  const requestProxy = (known: ControllerId<"request"> | null, spec: RequestSpec, ready: Promise<ControllerId<"request">> | null): Request => {
    let real = known;
    const target = async (): Promise<ControllerId<"request">> => (real ??= await ready!);
    const verb = (v: Verb) => async (reason?: string) => control(v, await target(), reason) as Promise<Snapshot<"request">>;
    const req = {
      get id() {
        return real ?? `request:pending`;
      },
      kind: "request" as const,
      caps: { start: "dispatch", pause: "hold", resume: "release", cancel: "abort" },
      spec,
      start: verb("start"),
      pause: verb("pause"),
      resume: verb("resume"),
      cancel: verb("cancel"),
      inspect: () => slotOf(real!).snapshot as Snapshot<"request">,
      observe: (fn: Listener<Snapshot<"request">>): Unsubscribe => {
        let off: Unsubscribe | null = null;
        let gone = false;
        void target().then((rid) => {
          if (!gone) off = base(rid, "request", slotOf(rid).caps).observe(fn as never);
        }, () => undefined);
        return () => {
          gone = true;
          off?.();
        };
      },
      then: <A, B>(ok?: ((r: ReturnType<typeof toResponse>) => A | PromiseLike<A>) | null, bad?: ((e: unknown) => B | PromiseLike<B>) | null): Promise<A | B> =>
        target().then(async (rid) => toResponse(await rpc<NetResponseData>("net.await", rid))).then(ok, bad),
    } as unknown as Request;
    if (known === null) void ready!.then((rid) => proxies.set(rid, req as unknown as AnyController), () => undefined);
    return req;
  };

  const jobProxy = (id: ControllerId<"job">): Job => {
    const name = id.slice("job:".length);
    return Object.assign(base(id, "job", slotOf(id).caps), {
      run: () => rpc<Snapshot<"process">>("job.run", name),
      history: (limit?: number) => rpc("cron.history", name, limit),
    }) as unknown as Job;
  };

  const storeOffs = new Set<Unsubscribe>();
  const storeCache = new Map<string, Map<string, StoreEntry>>();
  const storeProxy = (ns: string): Store => {
    const id = `store:${ns}` as ControllerId<"store">;
    const cache = storeCache.get(ns) ?? new Map<string, StoreEntry>();
    storeCache.set(ns, cache);
    const opened = rpc<ControllerId<"store">>("store.open", ns).then(() => undefined);
    opened.catch(() => undefined);
    const remember = (key: string, entry: StoreEntry | undefined): StoreEntry | undefined => (entry === undefined ? cache.delete(key) : cache.set(key, entry), entry);
    const write = async (op: Op): Promise<unknown> => {
      await opened;
      const env = envelope(op, `tab:${tabId}`);
      return (await call({ k: "rpc", name: "store.write", args: [env] })).value;
    };
    const watchers = new Set<{ key: string; fn: Listener<StoreEntry | undefined> }>();
    storeOffs.add(log.stream.subscribe((e) => {
      if (e.type !== "store.written" || e.data.ns !== ns) return;
      cache.delete(e.data.key);
      for (const w of watchers) if (w.key === e.data.key) void rpc<StoreEntry | undefined>("store.entry", ns, e.data.key).then((entry) => safely(w.fn, remember(e.data.key, entry)), onError);
    }));
    const store: Store = {
      ...(base(id, "store", {} as Entry["caps"]) as unknown as Omit<Store, "caps">),
      get caps() {
        return (slots.get(id)?.caps ?? {}) as unknown as Store["caps"];
      },
      inspect: () => slotOf(id).snapshot as Snapshot<"store">,
      observe: (fn) => base(id, "store", {}).observe(fn as never),
      namespace: ns,
      get: async (key) => (await store.entry(key))?.value,
      entry: async (key) => {
        await opened;
        return remember(key, await rpc<StoreEntry | undefined>("store.entry", ns, key));
      },
      peek: (key) => cache.get(key),
      set: async (key, value, o) => {
        const entry = (await write({ op: "store.set", ns, key, value: value as Json, ...(o?.ttl === undefined ? {} : { ttl: o.ttl }), ...(o?.ifRev === undefined ? {} : { ifRev: o.ifRev }) })) as StoreEntry;
        return remember(key, entry) as StoreEntry;
      },
      delete: async (key) => {
        cache.delete(key);
        return (await write({ op: "store.delete", ns, key })) as boolean;
      },
      list: async (o) => {
        await opened;
        return rpc("store.list", ns, o);
      },
      clear: async () => {
        cache.clear();
        return (await write({ op: "store.clear", ns })) as number;
      },
      watch: (key, fn) => {
        const w = { key, fn };
        watchers.add(w);
        return () => watchers.delete(w);
      },
    };
    return store;
  };

  const proxyFor = (id: ControllerId): AnyController | undefined => {
    const cached = proxies.get(id);
    if (cached !== undefined) return cached;
    const slot = slots.get(id);
    if (slot === undefined) return undefined;
    const kind = slot.snapshot.kind;
    const made: AnyController =
      kind === "process" ? (processProxy(id as ControllerId<"process">, null) as unknown as AnyController)
      : kind === "job" ? (jobProxy(id as ControllerId<"job">) as unknown as AnyController)
      : kind === "request" ? (requestProxy(id as ControllerId<"request">, { url: "" }, null) as unknown as AnyController)
      : kind === "store" ? (storeProxy(id.slice("store:".length)) as unknown as AnyController)
      : (base(id, kind, slot.caps) as unknown as AnyController);
    proxies.set(id, made);
    return made;
  };

  // ---- the Runtime --------------------------------------------------------
  const state: RuntimeState = {
    get: <K extends Kind>(id: ControllerId<K>) => proxyFor(id) as unknown as Controller<K> | undefined,
    list: <K extends Kind>(kind?: K) => [...slots.values()].filter((s) => kind === undefined || s.snapshot.kind === kind).flatMap((s) => proxyFor(s.snapshot.id) ?? []) as unknown as readonly Controller<K>[],
    children: (id) => [...slots.values()].filter((s) => s.snapshot.parent === id).flatMap((s) => proxyFor(s.snapshot.id) ?? []),
    getSnapshot: snapshotView,
    subscribe: (listener) => (listeners.add(listener), () => listeners.delete(listener)),
    events: {
      seq: () => log.stream.seq(),
      subscribe: (listener, o) => log.stream.subscribe(listener, o),
      tail: (limit, filter) => log.stream.tail(limit, filter),
      history: (q) => rpc<readonly RuntimeEvent[]>("events.history", q as { after?: number; limit: number; filter?: EventFilter }),
    },
  };

  const listOf = <K extends Kind>(kind: K): readonly Snapshot<K>[] => [...slots.values()].filter((s) => s.snapshot.kind === kind).map((s) => s.snapshot as unknown as Snapshot<K>);
  const observeKind = <K extends Kind>(kind: K) => (listener: Listener<readonly Snapshot<K>[]>): Unsubscribe => {
    let last: readonly Snapshot<K>[] = [];
    return state.subscribe(() => {
      const next = listOf(kind);
      if (next.length === last.length && next.every((s, i) => s === last[i])) return;
      last = next;
      listener(next);
    });
  };
  const idOf = (promise: Promise<OpResult>): Promise<ControllerId<never>> => promise.then((r) => r.target as ControllerId<never>);

  const exec: ExecController = Object.assign(
    (input: Parameters<ExecController>[0], opts: Parameters<ExecController>[1] = {}): Process => {
      const { start = true, ...rest } = opts;
      if (!start) throw new ControllerError("unsupported", "machine:main", "exec({ start: false }) is not available in a follower tab");
      const spec = { ...Object.fromEntries(Object.entries(rest).filter(([, v]) => v !== undefined)), command: toCommand(input) } as ExecSpec;
      const ready = idOf(dispatch({ op: "exec", spec }, { trust: spec.trust ?? "agent", ...(spec.grants === undefined ? {} : { grants: spec.grants }) }));
      return processProxy(null, ready as Promise<ControllerId<"process">>);
    },
    {
      get: (id: ControllerId<"process">) => proxyFor(id) as unknown as Process | undefined,
      list: () => state.list("process") as unknown as readonly Process[],
      observe: observeKind("process"),
    },
  );

  const cron: CronController = {
    register: async (job, o) => {
      const spec = { ...Object.fromEntries(Object.entries(job).filter(([, v]) => v !== undefined)), command: toCommand(job.command) } as unknown as JobSpec;
      const r = await dispatch({ op: "cron.register", spec, ...(o?.start === undefined ? {} : { start: o.start }) });
      return proxyFor(r.target!) as unknown as Job;
    },
    get: (id) => proxyFor(`job:${id}`) as unknown as Job | undefined,
    list: () => state.list("job") as unknown as readonly Job[],
    remove: (id) => rpc("cron.remove", id),
    export: () => rpc("cron.export"),
    observe: observeKind("job"),
    report: () => {
      throw new ControllerError("unsupported", "machine:main", "cron.report is configured on the leader tab");
    },
  };

  const store: StoreController = Object.assign((ns: string): Store => (proxyFor(`store:${ns}`) as unknown as Store | undefined) ?? (proxies.set(`store:${ns}`, storeProxy(ns) as unknown as AnyController), proxies.get(`store:${ns}`) as unknown as Store), {
    list: () => listOf("store"),
    estimate: () => rpc<Awaited<ReturnType<StoreController["estimate"]>>>("estimate"),
  });

  const net: NetController = {
    fetch: (input, init = {}) => {
      const { start: _start, ...rest } = init;
      const spec: RequestSpec = typeof input === "string" ? { url: input, ...rest } : { ...input, ...rest };
      return requestProxy(null, spec, idOf(dispatch({ op: "net.fetch", spec })) as Promise<ControllerId<"request">>);
    },
    setPolicy: (policy) => void rpc("net.setPolicy", policy).catch(onError),
    policy: () => policy,
    list: () => state.list("request") as unknown as readonly Request[],
    observe: observeKind("request"),
  };

  const fsCall = (verb: string) => (...args: unknown[]) => rpc(`fs.${verb}`, ...args);
  const fs = {
    readFile: fsCall("readFile"),
    writeFile: (path: string, data: unknown, o?: unknown) => {
      if (typeof data === "object" && data !== null && !(data instanceof Uint8Array)) return Promise.reject(new FsError("unsupported", "a follower tab cannot stream a write; pass a string or bytes"));
      return rpc("fs.writeFile", path, data, o);
    },
    list: fsCall("list"),
    stat: fsCall("stat"),
    mkdir: fsCall("mkdir"),
    rm: fsCall("rm"),
    rename: fsCall("rename"),
    watch: () => {
      throw new FsError("unsupported", "fs.watch is not available in a follower tab");
    },
  } as unknown as FsApi;

  let machineProxy: Controller<"machine"> | null = null;
  const machine = (): Controller<"machine"> => {
    if (machineProxy !== null) return machineProxy;
    const slot = (): Slot => slotOf("machine:main");
    machineProxy = {
      ...(base("machine:main", "machine", slots.get("machine:main")?.caps ?? {}) as unknown as Controller<"machine">),
      get caps() {
        return slot().caps as never;
      },
      start: async () => {
        await connected;
        if (closed) throw lost("machine:main", "this tab left the scope");
        return slot().snapshot as Snapshot<"machine">;
      },
      // The facade re-attaches observers on a switch, before the leader's welcome has arrived.
      observe: (fn: Listener<Snapshot<"machine">>): Unsubscribe => {
        let off: Unsubscribe | null = null;
        let gone = false;
        const attach = (): void => {
          if (!gone) off = base("machine:main", "machine", slot().caps).observe(fn as never);
        };
        if (slots.has("machine:main")) attach();
        else void connected.then(attach);
        return () => {
          gone = true;
          off?.();
        };
      },
      cancel: async () => {
        close("left the scope");
        return slot().snapshot as Snapshot<"machine">;
      },
    };
    return machineProxy;
  };

  const close = (reason = "this tab left the scope"): void => {
    if (closed) return;
    failLive(reason, true);
    closed = true;
    for (const off of storeOffs) off();
    storeOffs.clear();
    if (hello !== undefined) clearInterval(hello);
    channel.onmessage = null;
    channel.close();
    // Release anything parked on `connected`; each waiter re-checks `closed`.
    settle?.();
  };

  const runtime: Runtime = {
    role: "follower",
    get machine() {
      return machine();
    },
    state,
    events: state.events,
    exec,
    cron,
    store,
    net,
    fs,
    dispatch: (op: Op) => dispatch(op),
    dispatchEnvelope: async (env: OpEnvelope) => {
      const { value } = await call({ k: "dispatch", envelope: env });
      return { envelope: env, target: (value ?? null) as ControllerId | null };
    },
    persist: () => rpc("persist"),
    shutdown: async () => close(),
  } as unknown as Runtime;

  return { runtime, connect, seq: () => seq, close };
}

function serializeLost(id: ControllerId, message: string): SerializedError {
  return { name: "ControllerError", code: "leader-lost", message: `${id}: ${message}` };
}
