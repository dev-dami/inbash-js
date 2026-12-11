/**
 * The leader's side of the tab channel: answers followers, relays the event stream.
 *
 *   hello    -> welcome: every controller's snapshot + caps, the seq, the net policy
 *   call     -> runs on the runtime's own dispatch (dedupe by envelope id is that dispatch's),
 *               or on a named rpc for reads that are not ops; replies with value or error
 *   events   -> every committed event, in seq order, batched per microtask, each with its
 *               source controller's snapshot when the rev moved
 */
import { serializeError } from "../../core/controller.ts";
import type { ControllerId } from "../../core/controller.ts";
import type { RuntimeEvent } from "../../core/events.ts";
import { isEnvelope, type OpEnvelope } from "../../core/ops.ts";
import { CommandError } from "../../core/command.ts";
import { ExecError } from "../process.ts";
import type { Runtime } from "../assemble/types.ts";
import type { ChannelApi } from "./env.ts";
import { isMessage, type Entry, type Message, type Wire } from "./protocol.ts";

export interface Serving {
  /** Tell every follower this tab leads (after a boot or a promotion). */
  readonly announce: () => void;
  /** Stop answering; tell followers `bye`. Call after the runtime has flushed. */
  readonly close: () => void;
}

export function serveFollowers(rt: Runtime, ch: ChannelApi, tabId: string, onError: (error: unknown) => void): Serving {
  const sent = new Map<ControllerId, number>();
  let closed = false;

  const post = (m: Message): void => {
    if (!closed) ch.postMessage(m);
  };
  const entryOf = (id: ControllerId, force = false): Entry | undefined => {
    const c = rt.state.get(id);
    if (c === undefined) return undefined;
    const snapshot = c.inspect();
    if (!force && sent.get(id) === snapshot.rev) return undefined;
    sent.set(id, snapshot.rev);
    return { snapshot: snapshot as Entry["snapshot"], caps: c.caps as Entry["caps"] };
  };

  let pending: Wire[] = [];
  const flush = (): void => {
    const batch = pending;
    pending = [];
    if (batch.length > 0) post({ t: "events", leader: tabId, batch });
  };
  const off = rt.events.subscribe((event: RuntimeEvent) => {
    const entry = entryOf(event.source);
    pending.push(entry === undefined ? { event } : { event, entry });
    if (pending.length === 1) queueMicrotask(flush);
  });

  const welcome = (to: string): void => {
    const controllers = [...rt.state.getSnapshot().controllers.keys()].flatMap((id) => entryOf(id, true) ?? []);
    post({ t: "welcome", to, leader: tabId, seq: rt.events.seq(), controllers, policy: rt.net.policy() });
  };

  const rpc: Record<string, (...args: never[]) => Promise<unknown> | unknown> = {
    "store.open": (ns: string) => rt.store(ns).id,
    "store.get": (ns: string, key: string) => rt.store(ns).get(key),
    "store.entry": (ns: string, key: string) => rt.store(ns).entry(key),
    "store.list": (ns: string, options?: { prefix?: string; limit?: number }) => rt.store(ns).list(options),
    "store.write": async (from: string, env: OpEnvelope) => {
      const op = env.op;
      if (op.op !== "store.set" && op.op !== "store.delete" && op.op !== "store.clear") throw new CommandError("bad-shape", "store.write takes a store op");
      const store = rt.store(op.ns);
      const before = op.op === "store.delete" ? (await store.entry(op.key)) !== undefined : op.op === "store.clear" ? (await store.list()).length : null;
      await rt.dispatchEnvelope({ ...env, origin: `tab:${from}` });
      return op.op === "store.set" ? store.entry(op.key) : before;
    },
    "exec.await": async (id: ControllerId<"process">) => {
      const proc = rt.exec.get(id);
      if (proc === undefined) throw Object.assign(new Error(`no process ${id}`), { code: "not-found" });
      return await proc;
    },
    "process.signal": (id: ControllerId<"process">, signal: Parameters<NonNullable<ReturnType<Runtime["exec"]["get"]>>["signal"]>[0]) => {
      const proc = rt.exec.get(id);
      if (proc === undefined) throw Object.assign(new Error(`no process ${id}`), { code: "not-found" });
      return proc.signal(signal);
    },
    "net.await": async (id: ControllerId<"request">) => {
      const req = rt.net.list().find((r) => r.id === id);
      if (req === undefined) throw Object.assign(new Error(`no request ${id}`), { code: "not-found" });
      const { url, status, headers, body, cache } = await req;
      return { url, status, headers, body, cache };
    },
    "cron.history": (id: string, limit?: number) => rt.cron.get(id)?.history(limit) ?? [],
    "cron.export": () => rt.cron.export(),
    "cron.remove": (id: string) => rt.cron.remove(id),
    "job.run": (id: string) => {
      const job = rt.cron.get(id);
      if (job === undefined) throw Object.assign(new Error(`no job ${id}`), { code: "not-found" });
      return job.run();
    },
    "events.history": (q: Parameters<Runtime["events"]["history"]>[0]) => rt.events.history(q),
    "net.setPolicy": (p: Parameters<Runtime["net"]["setPolicy"]>[0]) => rt.net.setPolicy(p),
    persist: () => rt.persist(),
    estimate: () => rt.store.estimate(),
  };
  for (const verb of ["readFile", "writeFile", "list", "stat", "mkdir", "rm", "rename"] as const) {
    rpc[`fs.${verb}`] = (...args: never[]) => (rt.fs[verb] as (...a: unknown[]) => unknown)(...args);
  }

  const reply = (to: string, cid: string, run: () => Promise<{ value: unknown; target?: ControllerId | null }>): void => {
    run().then(
      ({ value, target }) => {
        const entry = target === undefined || target === null ? undefined : entryOf(target, true);
        flush();
        post({ t: "reply", to, cid, ok: true, value, entries: entry === undefined ? [] : [entry] });
      },
      (error: unknown) => {
        flush();
        const result = error instanceof ExecError ? error.result : undefined;
        post({ t: "reply", to, cid, ok: false, error: serializeError(error), ...(result === undefined ? {} : { result }) });
      },
    );
  };

  ch.onmessage = (e) => {
    const m: unknown = e.data;
    if (closed || !isMessage(m)) return;
    try {
      if (m.t === "hello") welcome(m.from);
      else if (m.t === "call") {
        const { call, from, cid } = m;
        reply(from, cid, async () => {
          if (call.k === "dispatch") {
            const env = call.envelope;
            if (!isEnvelope(env)) throw new CommandError("bad-shape", "bad envelope");
            const result = await rt.dispatchEnvelope({ ...env, origin: `tab:${from}` });
            return { value: result.target, target: result.target };
          }
          const fn = rpc[call.name];
          if (fn === undefined) throw Object.assign(new Error(`unknown rpc ${call.name}`), { code: "unsupported" });
          return { value: await (fn as (...a: unknown[]) => unknown)(...(call.name === "store.write" ? [from, ...call.args] : call.args)) };
        });
      }
    } catch (error) {
      onError(error);
    }
  };

  return {
    announce: () => post({ t: "leader", leader: tabId }),
    close: () => {
      if (closed) return;
      flush();
      off();
      post({ t: "bye", leader: tabId });
      closed = true;
      ch.onmessage = null;
      ch.close();
    },
  };
}
