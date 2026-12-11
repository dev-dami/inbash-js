import { ControllerMachine } from "../../src/core/machine.ts";
import type { Caps, MachineDetail, Verb } from "../../src/core/controller.ts";
import { createDispatch, type Dispatch, type OpHandlers } from "../../src/core/ops.ts";
import { createState, type StateWriter } from "../../src/core/state.ts";
import type { Guest } from "../../src/kernel/guest.ts";
import { createExecRuntime, type ExecRuntime, type ExecRuntimeOptions } from "../../src/runtime/exec/index.ts";

const MACHINE_CAPS: Caps<"machine"> = { start: "boot", pause: "halt-cpu", resume: "run-cpu", cancel: "shutdown" };

/** The dispatch source: a machine controller that does nothing. */
class TestMachine extends ControllerMachine<"machine"> {
  constructor(state: StateWriter) {
    const detail: MachineDetail = {
      phase: "ready",
      memoryBytes: 0,
      image: { id: "test", bytesFetched: 0, bytesTotal: null },
      bootMs: null,
      restoreMs: null,
      role: "leader",
    };
    super(state, { id: "machine:main", kind: "machine", caps: MACHINE_CAPS, label: "main", detail });
  }

  protected effect(_verb: Verb, _reason: string | null, _signal: AbortSignal): void {}
}

const unused = (): never => {
  throw new Error("not an exec op");
};

export interface Harness {
  readonly state: StateWriter;
  readonly dispatch: Dispatch;
  readonly runtime: ExecRuntime;
}

export function harness(guest: Guest, extra: Partial<Pick<ExecRuntimeOptions, "rpc" | "now" | "pool">> = {}): Harness {
  const state = createState(extra.now ? { now: extra.now } : {});
  new TestMachine(state);
  let dispatch: Dispatch = () => Promise.reject(new Error("dispatch not wired"));
  const runtime = createExecRuntime({ state, guest, dispatch: (env) => dispatch(env), ...extra });
  const handlers: OpHandlers = {
    "cron.register": unused,
    "cron.run": unused,
    "store.set": unused,
    "store.delete": unused,
    "store.clear": unused,
    "net.fetch": unused,
    control: unused,
    ...runtime.handlers,
  };
  dispatch = createDispatch(state, "machine:main", handlers);
  return { state, dispatch, runtime };
}
