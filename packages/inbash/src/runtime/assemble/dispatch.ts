/**
 * The runtime's op funnel. The dispatch exists before the pieces (they take it as a
 * dependency), so it starts on a table of not-wired handlers; handlers are looked up
 * at call time, so `wire()` filling the table is enough.
 *
 * Control routing: `job:*` targets go to cron (jobs are rows, not live controllers);
 * any other target is a live controller in state, and the verb is called on it.
 */
import { ControllerError, type ControllerId } from "../../core/controller.ts";
import { createDispatch, type Dispatch, type Op, type OpHandlers, type OpName } from "../../core/ops.ts";
import type { StateWriter } from "../../core/state.ts";
import type { CronRuntime } from "../cron/controller.ts";
import type { ExecRuntime } from "../exec/index.ts";
import type { Net } from "../net/index.ts";
import type { StoreRuntime } from "../store/index.ts";

type MutableHandlers = { -readonly [N in OpName]: OpHandlers[N] };
type ControlOp = Extract<Op, { readonly op: "control" }>;

export interface DispatchPieces {
  readonly exec: Pick<ExecRuntime, "handlers">;
  readonly store: Pick<StoreRuntime, "handlers">;
  readonly cron: Pick<CronRuntime, "handlers" | "control">;
  readonly net: Pick<Net, "handle">;
}

export interface DispatchTable {
  readonly dispatch: Dispatch;
  /** Fill the table. Until then every op fails "runtime handlers are not wired yet". */
  readonly wire: (pieces: DispatchPieces) => void;
}

export function createDispatchTable(state: StateWriter, source: ControllerId): DispatchTable {
  const notWired = (): never => {
    throw new Error("runtime handlers are not wired yet");
  };
  const handlers: MutableHandlers = {
    exec: notWired,
    "cron.register": notWired,
    "cron.run": notWired,
    "store.set": notWired,
    "store.delete": notWired,
    "store.clear": notWired,
    "net.fetch": notWired,
    control: notWired,
  };
  const dispatch = createDispatch(state, source, handlers);

  const wire = ({ exec, store, cron, net }: DispatchPieces): void => {
    Object.assign(handlers, exec.handlers, store.handlers, cron.handlers, {
      "net.fetch": net.handle,
      control: async (op: ControlOp): Promise<ControllerId> => {
        if (op.target.startsWith("job:")) return cron.control(op);
        const target = state.get(op.target);
        if (target === undefined) throw new ControllerError("not-found", op.target, `no controller ${op.target}`);
        await (target[op.verb] as (reason?: string) => Promise<unknown>)(op.reason);
        return op.target;
      },
    } satisfies Partial<MutableHandlers>);
  };

  return { dispatch, wire };
}
