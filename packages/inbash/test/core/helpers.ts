import { ControllerMachine } from "../../src/core/machine.ts";
import type { Caps, ControllerId, StoreDetail, Verb } from "../../src/core/controller.ts";
import type { PendingEvent, StateWriter } from "../../src/core/state.ts";

export const STORE_CAPS: Caps<"store"> = { start: "open", pause: "freeze-writes", resume: "thaw", cancel: "close" };

/** Smallest real controller: a store namespace with no backing data. */
export class TestStore extends ControllerMachine<"store"> {
  constructor(state: StateWriter, name: string, options: { parent?: ControllerId; caps?: Caps<"store"> } = {}) {
    const detail: StoreDetail = { namespace: name, keys: 0, bytes: 0, lastWriteAt: null };
    super(state, { id: `store:${name}`, kind: "store", caps: options.caps ?? STORE_CAPS, parent: options.parent ?? null, label: name, detail });
  }

  protected effect(_verb: Verb, _reason: string | null, _signal: AbortSignal): void | Promise<void> {}

  get log(): StateWriter["events"] {
    return this.state.events;
  }

  write(key: string): void {
    const keys = this.inspect().detail.keys + 1;
    const event: PendingEvent = { type: "store.written", data: { ns: this.inspect().detail.namespace, key, op: "set", rev: keys } };
    this.update({ detail: { ...this.inspect().detail, keys } }, [event]);
  }

  /** Emit an event without changing the snapshot. */
  note(key: string): void {
    this.update({}, [{ type: "store.written", data: { ns: this.inspect().detail.namespace, key, op: "delete", rev: 0 } }]);
  }

  /** Emit a store.opened event without changing the snapshot. */
  opened(keys: number, bytes: number): void {
    this.update({}, [{ type: "store.opened", data: { ns: this.inspect().detail.namespace, keys, bytes } }]);
  }

  succeed(): void {
    this.finish("succeeded");
  }

  fail(): void {
    this.finish("failed", { name: "Error", code: "boom", message: "boom" });
  }
}

export const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
