/**
 * Test wiring for cron: a small ExecController built on TestGuest (the only
 * allowed double), a machine controller to own dispatch events, and a "tab"
 * that composes state + dispatch + cron over a shared Db.
 */
import { toCommand } from "../../src/core/command.ts";
import type { Command, CommandInput } from "../../src/core/command.ts";
import { ControllerMachine } from "../../src/core/machine.ts";
import { createDispatch, envelope } from "../../src/core/ops.ts";
import type { Dispatch, OpHandlers } from "../../src/core/ops.ts";
import type { ControllerId, MachineDetail, Signal, Snapshot, Verb } from "../../src/core/controller.ts";
import { createState } from "../../src/core/state.ts";
import type { StateWriter } from "../../src/core/state.ts";
import type { RuntimeEvent } from "../../src/core/events.ts";
import type { ExecController, ExecOptions, ExecResult, Process } from "../../src/runtime/process.ts";
import type { Db } from "../../src/runtime/db/index.ts";
import { createTestGuest } from "../../src/testing/index.ts";
import type { TestGuest } from "../../src/testing/index.ts";
import { createCron } from "../../src/runtime/cron.ts";
import type { CronDeps, CronRuntime } from "../../src/runtime/cron.ts";

const MACHINE_DETAIL: MachineDetail = {
  phase: "ready",
  memoryBytes: 0,
  image: { id: "test", bytesFetched: 0, bytesTotal: null },
  bootMs: null,
  restoreMs: null,
  role: "leader",
};

class TestMachine extends ControllerMachine<"machine"> {
  constructor(state: StateWriter) {
    super(state, {
      id: "machine:main",
      kind: "machine",
      caps: { start: "boot", pause: "halt-cpu", resume: "run-cpu", cancel: "shutdown" },
      label: "main",
      detail: MACHINE_DETAIL,
    });
  }
  protected effect(): void {}
}

class TestProcess extends ControllerMachine<"process"> implements Process {
  readonly #guest: TestGuest;
  readonly #command: Command;
  readonly #options: ExecOptions;
  readonly #done: Promise<ExecResult>;
  #resolve!: (result: ExecResult) => void;
  #handle: ReturnType<TestGuest["spawn"]> | null = null;
  #timer: ReturnType<typeof setTimeout> | null = null;
  #stdout = "";
  #stderr = "";
  #startedAt = 0;

  constructor(state: StateWriter, guest: TestGuest, id: string, command: Command, options: ExecOptions) {
    super(state, {
      id: `process:${id}`,
      kind: "process",
      caps: { start: "spawn", pause: "SIGSTOP", resume: "SIGCONT", cancel: "SIGTERM-then-SIGKILL" },
      parent: options.parent ?? null,
      label: options.label ?? "test",
      command,
      detail: { pid: null, exitCode: null, signal: null, stdoutBytes: 0, stderrBytes: 0, startedAt: null, endedAt: null },
    });
    this.#guest = guest;
    this.#command = command;
    this.#options = options;
    this.#done = new Promise((resolve) => (this.#resolve = resolve));
  }

  get #gid(): string {
    return this.id.slice("process:".length);
  }

  readonly output = (): (() => void) => () => {};
  readonly signal = async (signal: Signal): Promise<Snapshot<"process">> => {
    await this.#guest.signal(this.#gid, signal);
    return this.inspect();
  };

  // biome-ignore lint/suspicious/noThenProperty: Process is thenable by contract.
  then<A = ExecResult, B = never>(ok?: ((v: ExecResult) => A | PromiseLike<A>) | null, bad?: ((e: unknown) => B | PromiseLike<B>) | null): PromiseLike<A | B> {
    return this.#done.then(ok, bad);
  }

  protected async effect(verb: Verb): Promise<void> {
    if (verb === "start") {
      this.#startedAt = Date.now();
      const handle = this.#guest.spawn({ id: this.#gid, command: this.#command });
      this.#handle = handle;
      handle.onOutput((stream, bytes) => {
        const text = new TextDecoder().decode(bytes);
        if (stream === "stdout") this.#stdout += text;
        else this.#stderr += text;
      });
      if (this.#options.timeoutMs !== undefined) {
        this.#timer = setTimeout(() => void this.cancel("timeout").catch(() => {}), this.#options.timeoutMs);
      }
      void handle.exit.then((exit) => {
        if (this.#timer !== null) clearTimeout(this.#timer);
        const result: ExecResult = { ...exit, stdout: this.#stdout, stderr: this.#stderr, truncated: false, durationMs: Date.now() - this.#startedAt };
        const detail = { ...this.inspect().detail, exitCode: exit.exitCode, signal: exit.signal, endedAt: Date.now() };
        const ok = exit.exitCode === 0;
        // A cancel in flight commits `cancelled`; otherwise the exit is the outcome.
        queueMicrotask(() => {
          this.finish(ok ? "succeeded" : "failed", ok ? null : { name: "ExecError", code: "exit", message: `exit ${exit.exitCode ?? exit.signal}` }, { detail }, [
            { type: "process.exited", data: { exitCode: exit.exitCode, signal: exit.signal, durationMs: result.durationMs } },
          ]);
          this.#resolve(result);
        });
      });
    } else if (verb === "pause") await this.#guest.signal(this.#gid, "STOP");
    else if (verb === "resume") await this.#guest.signal(this.#gid, "CONT");
    else if (verb === "cancel" && this.#handle !== null) {
      await this.#guest.signal(this.#gid, "TERM");
    }
  }
}

export function createTestExec(state: StateWriter, guest: TestGuest, prefix = "p"): ExecController {
  let n = 0;
  const procs = new Map<ControllerId<"process">, TestProcess>();
  const exec = ((input: CommandInput, options: ExecOptions = {}) => {
    const proc = new TestProcess(state, guest, `${prefix}${++n}`, toCommand(input), options);
    procs.set(proc.id, proc);
    if (options.start !== false) void proc.start().catch(() => {});
    return proc;
  }) as unknown as ExecController;
  return Object.assign(exec, {
    get: (id: ControllerId<"process">) => procs.get(id),
    list: () => [...procs.values()],
    observe: () => () => {},
  });
}

export interface Tab {
  readonly state: StateWriter;
  readonly guest: TestGuest;
  readonly exec: ExecController;
  readonly cron: CronRuntime;
  readonly dispatch: Dispatch;
  readonly events: (type?: RuntimeEvent["type"]) => RuntimeEvent[];
  /** A reload: the scheduler stops and every later db call of this tab never returns (the tab is gone). */
  readonly kill: () => void;
}

export interface TabOptions {
  /** Wrap the tab's exec (e.g. one that throws). */
  readonly exec?: (exec: ExecController) => ExecController;
  /** Wrap the tab's db view (e.g. to act between a claim and its result). */
  readonly db?: (db: Db) => Db;
  /** Where cron reports background write errors. */
  readonly onError?: (error: unknown) => void;
  /** Extra cron deps (report transport, jitter source, online target). */
  readonly cron?: Pick<CronDeps, "net" | "random" | "onlineTarget">;
}

/** A db view that stops answering once `dead()` is true. */
function gated(db: Db, dead: () => boolean): Db {
  return new Proxy(db, {
    get(target, key, receiver) {
      const value = Reflect.get(target, key, receiver) as unknown;
      if (typeof value !== "function" || key === "close") return value;
      return (...args: unknown[]) => (dead() ? new Promise(() => {}) : (value as (...a: unknown[]) => unknown).apply(target, args));
    },
  });
}

/** One simulated tab: its own state, guest, exec and cron, over a shared db. */
export function createTab(shared: Db, tabId: string, guest: TestGuest = createTestGuest(), options: TabOptions = {}): Tab {
  const state = createState();
  new TestMachine(state);
  const base = createTestExec(state, guest, tabId);
  const exec = options.exec ? options.exec(base) : base;
  let dead = false;
  const view = gated(shared, () => dead);
  const db = options.db ? options.db(view) : view;
  let dispatch!: Dispatch;
  const cron = createCron({ state, db, exec, tabId, dispatch: (env) => dispatch(env), ...(options.onError ? { onError: options.onError } : {}), ...options.cron });
  const fail = (): never => {
    throw new Error("not wired in cron tests");
  };
  const handlers: OpHandlers = {
    exec: (op) => {
      const { command, ...options } = op.spec;
      return exec(command, options).id;
    },
    "cron.register": cron.handlers["cron.register"],
    "cron.run": cron.handlers["cron.run"],
    "store.set": fail,
    "store.delete": fail,
    "store.clear": fail,
    "net.fetch": fail,
    control: (op) => (op.target.startsWith("job:") ? cron.control(op) : fail()),
  };
  dispatch = createDispatch(state, "machine:main", handlers);
  const all: RuntimeEvent[] = [];
  state.events.subscribe((e) => all.push(e));
  const kill = (): void => {
    cron.close();
    dead = true;
  };
  return { state, guest, exec, cron, dispatch, kill, events: (type) => (type === undefined ? [...all] : all.filter((e) => e.type === type)) };
}

export { envelope };
