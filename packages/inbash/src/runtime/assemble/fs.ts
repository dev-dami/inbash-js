/**
 * Wires runtime.fs: the guest gate is wrapped so fs verbs queue until the machine is
 * up (gate.open) and reject once it is down (gate.kill). The guest's own `fs` is only
 * reachable through the inner Guest the gate is attached to.
 *
 * @internal
 */
import { ControllerError } from "../../core/controller.ts";
import type { GuestFs } from "../../kernel/guest.ts";
import type { GuestGate } from "../machine/gate.ts";
import { createFs, type FsApi } from "../fs.ts";
import type { StateWriter } from "../../core/state.ts";

export function createFsRuntime(options: {
  readonly gate: GuestGate;
  readonly state: Pick<StateWriter, "commit">;
  readonly source: "machine:main";
}): { readonly gate: GuestGate; readonly fs: FsApi } {
  const { gate, state, source } = options;
  let inner: GuestFs | null | undefined;
  let up = false;
  let dead = false;
  let waiters: Array<{ resolve: (g: GuestFs) => void; reject: (e: unknown) => void }> = [];

  const settle = (): void => {
    if (dead) {
      const e = new ControllerError("machine-down", source, "the machine is down");
      for (const w of waiters.splice(0)) w.reject(e);
    } else if (up) {
      for (const w of waiters.splice(0)) {
        if (inner) w.resolve(inner);
        else w.reject(new ControllerError("unsupported", source, "this kernel has no guest file API"));
      }
    }
  };

  const guest = (): Promise<GuestFs> => {
    if (dead) return Promise.reject(new ControllerError("machine-down", source, "the machine is down"));
    if (up) return inner ? Promise.resolve(inner) : Promise.reject(new ControllerError("unsupported", source, "this kernel has no guest file API"));
    return new Promise((resolve, reject) => waiters.push({ resolve, reject }));
  };

  const wrapped: GuestGate = {
    ...gate,
    attach(g) {
      inner = g.fs;
      gate.attach(g);
    },
    open() {
      gate.open();
      up = true;
      settle();
    },
    close(reason) {
      gate.close(reason);
      up = false;
    },
    kill() {
      gate.kill();
      dead = true;
      up = false;
      settle();
    },
  };

  const fs = createFs({
    guest,
    emit: (data) => void state.commit(source, {}, [{ type: "fs.write", data }]),
  });
  return { gate: wrapped, fs };
}
