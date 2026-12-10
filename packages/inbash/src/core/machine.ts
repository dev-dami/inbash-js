/**
 * ControllerMachine: the one implementation of the controller contract. Every
 * concrete controller (machine, process, job, store, request) extends it and
 * supplies only `effect`, the kind-specific work behind a verb. The base owns
 * the rules:
 *
 *   verb(reason)  ->  caps check ("unsupported"), in-flight check and TRANSITIONS check
 *                     ("invalid-transition"), take the in-flight slot,
 *                     cancel: cascade to live children first (all settle; failures are
 *                     reported in the commit's `error`, code "cascade"),
 *                     await effect(verb), re-check, commit + `controller.transition`,
 *                     free the slot, resolve with the committed snapshot.
 *
 * One verb runs at a time per controller: a verb called while another is in
 * flight rejects `invalid-transition` at once and never runs its effect.
 *
 * Work that ends on its own (a process exits, a request completes) calls
 * `finish`. Detail changes go through `update`. Both commit through RuntimeState.
 */
import type { Command } from "./command.ts";
import { ControllerError, TRANSITIONS, isTerminal, serializeError } from "./controller.ts";
import type { Caps, Controller, ControllerId, DetailOf, Kind, Listener, SerializedError, Snapshot, Unsubscribe, Verb } from "./controller.ts";
import type { PendingEvent, StateWriter } from "./state.ts";

export interface MachineInit<K extends Kind> {
  readonly id: ControllerId<K>;
  readonly kind: K;
  readonly caps: Caps<K>;
  readonly parent?: ControllerId | null;
  readonly label: string;
  readonly command?: Command | null;
  readonly detail: DetailOf[K];
}

type Patch<K extends Kind> = Partial<Omit<Snapshot<K>, "id" | "kind" | "rev" | "seq">>;

export abstract class ControllerMachine<K extends Kind> implements Controller<K> {
  readonly id: ControllerId<K>;
  readonly kind: K;
  readonly caps: Caps<K>;
  readonly start: Controller<K>["start"];
  readonly pause: Controller<K>["pause"];
  readonly resume: Controller<K>["resume"];
  readonly cancel: Controller<K>["cancel"];
  readonly inspect: () => Snapshot<K>;
  readonly observe: (listener: Listener<Snapshot<K>>) => Unsubscribe;
  protected readonly state: StateWriter;
  #snapshot: Snapshot<K>;
  /** The verb whose effect is running, if any. */
  #inflight: Verb | null = null;

  constructor(state: StateWriter, init: MachineInit<K>) {
    this.state = state;
    this.id = init.id;
    this.kind = init.kind;
    this.caps = init.caps;
    this.start = this.#verb("start") as Controller<K>["start"];
    this.pause = this.#verb("pause") as Controller<K>["pause"];
    this.resume = this.#verb("resume") as Controller<K>["resume"];
    this.cancel = this.#verb("cancel") as Controller<K>["cancel"];
    this.inspect = () => this.#snapshot;
    this.observe = (listener) => state.observe(this.id, listener);
    this.#snapshot = state.register<K>(this, {
      id: init.id,
      kind: init.kind,
      status: "idle",
      parent: init.parent ?? null,
      label: init.label,
      command: init.command ?? null,
      error: null,
      detail: init.detail,
    });
  }

  /**
   * The kind-specific work behind a verb (spawn, SIGSTOP, arm...). It runs after
   * the transition is checked and before it is committed; if it throws, the verb
   * rejects with that error and nothing is committed.
   */
  protected abstract effect(verb: Verb, reason: string | null): void | Promise<void>;

  /** Commit a change that is not a verb (detail, output counters). */
  protected update(patch: Patch<K>, events: readonly PendingEvent[]): Snapshot<K> {
    this.#snapshot = this.state.commit(this.id, patch, events);
    return this.#snapshot;
  }

  /** End on its own: running or paused (or idle) -> succeeded | failed. Returns null if already terminal. */
  protected finish(
    to: "succeeded" | "failed",
    error: SerializedError | null = null,
    patch: Patch<K> = {},
    events: readonly PendingEvent[] = [],
  ): Snapshot<K> | null {
    const from = this.#snapshot.status;
    if (isTerminal(from)) return null;
    return this.update({ ...patch, status: to, error }, [
      ...events,
      { type: "controller.transition", data: { verb: null, from, to, reason: null, error } },
    ]);
  }

  #verb(verb: Verb): (reason?: string) => Promise<Snapshot<K>> {
    return async (reason) => {
      this.#check(verb);
      if (this.#inflight !== null) {
        throw new ControllerError("invalid-transition", this.id, `cannot ${verb} ${this.id}: ${this.#inflight} is in flight`);
      }
      this.#inflight = verb;
      try {
        const error = verb === "cancel" ? await this.#cascade(reason) : null;
        await this.effect(verb, reason ?? null);
        this.#check(verb);
        const from = this.#snapshot.status;
        const { to } = TRANSITIONS[verb];
        return this.update({ status: to, error }, [
          { type: "controller.transition", data: { verb, from, to, reason: reason ?? null, error } },
        ]);
      } finally {
        this.#inflight = null;
      }
    };
  }

  #check(verb: Verb): void {
    if (this.caps[verb] === false) throw new ControllerError("unsupported", this.id, `${this.id} does not support ${verb}`);
    const { status } = this.#snapshot;
    if (!TRANSITIONS[verb].from.includes(status)) {
      throw new ControllerError("invalid-transition", this.id, `cannot ${verb} ${this.id}: it is ${status}`);
    }
  }

  /**
   * Cancel every live child and wait for all of them to settle. A child that
   * ended (or is busy) meanwhile is fine; any other failure is collected, and
   * the parent still cancels, carrying them as one SerializedError (code "cascade").
   */
  async #cascade(reason: string | undefined): Promise<SerializedError | null> {
    const live = this.state.children(this.id).filter((child) => !isTerminal(child.inspect().status) && child.caps.cancel !== false);
    const results = await Promise.allSettled(live.map((child) => child.cancel(reason)));
    const failures: string[] = [];
    results.forEach((result, i) => {
      if (result.status === "fulfilled") return;
      const error: unknown = result.reason;
      if (error instanceof ControllerError && error.code === "invalid-transition") return;
      failures.push(`${live[i]!.id}: ${serializeError(error).message}`);
    });
    if (failures.length === 0) return null;
    return { name: "AggregateError", code: "cascade", message: `cancel cascade failed for ${failures.length} child(ren): ${failures.join("; ")}` };
  }
}
