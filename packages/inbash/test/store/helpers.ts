import { ControllerMachine } from "../../src/core/machine.ts";
import type { Caps, MachineDetail, Verb } from "../../src/core/controller.ts";
import { createDispatch, type Dispatch, type OpHandlers } from "../../src/core/ops.ts";
import { createState, type StateWriter } from "../../src/core/state.ts";
import { createMemoryDb, type Db } from "../../src/runtime/db/index.ts";
import { createStoreRuntime, type StoreRuntime } from "../../src/runtime/store/index.ts";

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
  throw new Error("not a store op");
};

export interface Harness {
  readonly state: StateWriter;
  readonly db: Db;
  readonly dispatch: Dispatch;
  readonly runtime: StoreRuntime;
  readonly clock: { now: number };
}

export async function harness(): Promise<Harness> {
  const clock = { now: 1_000_000 };
  const now = (): number => clock.now;
  const state = createState({ now });
  new TestMachine(state);
  const db = await createMemoryDb({ now });
  let dispatch: Dispatch = () => Promise.reject(new Error("dispatch not wired"));
  const runtime = createStoreRuntime({ state, db, now, dispatch: (env) => dispatch(env), sweepMs: 0, source: "machine:main" });
  const handlers: OpHandlers = {
    exec: unused,
    "cron.register": unused,
    "cron.run": unused,
    "net.fetch": unused,
    control: unused,
    ...runtime.handlers,
  };
  dispatch = createDispatch(state, "machine:main", handlers);
  return { state, db, dispatch, runtime, clock };
}

export const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
