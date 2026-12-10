/**
 * ControllerMachine: the one implementation of the controller contract. Every
 * concrete controller (machine, process, job, store, request) extends it and
 * supplies only `effect`, the kind-specific work behind a verb. The base owns
 * the rules:
 *
 *   verb(reason)  ->  caps check ("unsupported"), in-flight check and TRANSITIONS check
 *                     ("invalid-transition"), take the in-flight slot,
 *                     await effect(verb, reason, signal), re-check, commit +
 *                     `controller.transition`, free the slot, resolve with the snapshot.
 *
 * start, pause and resume are mutually exclusive: one called while another (or
 * a cancel) is in flight rejects `invalid-transition` at once and never runs
 * its effect.
 *
 * Cancel always wins. cancel during an in-flight start/pause/resume aborts that
 * verb's AbortSignal and waits for its effect to settle (promptly if the effect
 * honours the signal); the preempted verb rejects ControllerError("cancelled")
 * and commits nothing. cancel then cascades to live children (each preempted
 * the same way; all settle; failures are reported in the commit's `error`,
 * code "cascade"), runs effect("cancel") and commits `cancelled`. A second
 * cancel while one is in flight returns the same promise.
 *
 * A verb whose controller reaches a terminal status (via `finish`) while it is
 * in flight resolves with that terminal snapshot and commits nothing more; a
 * cancel that loses to a natural finish does not rewrite the status.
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
  /** The start/pause/resume whose effect is running, if any. `settled` never rejects. */
  #inflight: { readonly verb: Verb; readonly abort: AbortController; readonly settled: Promise<void> } | null = null;
  /** The cancel in flight, if any; concurrent cancels share it. */
  #cancelling: Promise<Snapshot<K>> | null = null;

  constructor(state: StateWriter, init: MachineInit<K>) {
    this.state = state;
    this.id = init.id;
    this.kind = init.kind;
    this.caps = init.caps;
    this.start = this.#verb("start") as Controller<K>["start"];
    this.pause = this.#verb("pause") as Controller<K>["pause"];
    this.resume = this.#verb("resume") as Controller<K>["resume"];
    this.cancel = ((reason?: string) => this.#cancel(reason)) as Controller<K>["cancel"];
    // Read through to the state: a rebase re-stamps the seqs of snapshots committed before it.
    this.inspect = () => (this.#snapshot = state.snapshotOf(this) ?? this.#snapshot);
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
   * rejects with that error and nothing is committed. `signal` aborts when a
   * cancel preempts the verb: stop the work and settle (throwing is fine).
   */
  protected abstract effect(verb: Verb, reason: string | null, signal: AbortSignal): void | Promise<void>;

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

  #verb(verb: Exclude<Verb, "cancel">): (reason?: string) => Promise<Snapshot<K>> {
    return async (reason) => {
      this.#check(verb);
      const busy = this.#cancelling !== null ? "cancel" : this.#inflight?.verb;
      if (busy !== undefined) {
        throw new ControllerError("invalid-transition", this.id, `cannot ${verb} ${this.id}: ${busy} is in flight`);
      }
      const abort = new AbortController();
      let done!: () => void;
      const settled = new Promise<void>((resolve) => (done = resolve));
      this.#inflight = { verb, abort, settled };
      try {
        try {
          await this.effect(verb, reason ?? null, abort.signal);
        } catch (error) {
          if (!abort.signal.aborted) throw error;
        }
        if (abort.signal.aborted) {
          throw new ControllerError("cancelled", this.id, `${verb} ${this.id} was preempted by cancel`);
        }
        if (isTerminal(this.#snapshot.status)) return this.#snapshot;
        this.#check(verb);
        const from = this.#snapshot.status;
        const { to } = TRANSITIONS[verb];
        return this.update({ status: to, error: null }, [
          { type: "controller.transition", data: { verb, from, to, reason: reason ?? null, error: null } },
        ]);
      } finally {
        this.#inflight = null;
        done();
      }
    };
  }

  #cancel(reason: string | undefined): Promise<Snapshot<K>> {
    if (this.#cancelling !== null) return this.#cancelling;
    try {
      this.#check("cancel");
    } catch (error) {
      return Promise.reject(error);
    }
    const run = async (): Promise<Snapshot<K>> => {
      const preempted = this.#inflight;
      if (preempted !== null) {
        preempted.abort.abort(new ControllerError("cancelled", this.id, `${preempted.verb} ${this.id} was preempted by cancel`));
        await preempted.settled;
      }
      const error = await this.#cascade(reason);
      await this.effect("cancel", reason ?? null, new AbortController().signal);
      if (isTerminal(this.#snapshot.status)) return this.#snapshot;
      this.#check("cancel");
      const from = this.#snapshot.status;
      return this.update({ status: "cancelled", error }, [
        { type: "controller.transition", data: { verb: "cancel", from, to: "cancelled", reason: reason ?? null, error } },
      ]);
    };
    const promise = run().finally(() => {
      if (this.#cancelling === promise) this.#cancelling = null;
    });
    this.#cancelling = promise;
    return promise;
  }

  #check(verb: Verb): void {
    if (this.caps[verb] === false) throw new ControllerError("unsupported", this.id, `${this.id} does not support ${verb}`);
    const { status } = this.#snapshot;
    if (!TRANSITIONS[verb].from.includes(status)) {
      throw new ControllerError("invalid-transition", this.id, `cannot ${verb} ${this.id}: it is ${status}`);
    }
  }

  /**
   * Cancel every live child (preempting any in-flight verb) and wait for all of
   * them to settle. A child that ended meanwhile is fine; any other failure is collected, and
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
