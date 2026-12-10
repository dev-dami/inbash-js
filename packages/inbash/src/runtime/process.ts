/**
 * exec: run Linux commands in the guest. A Process is a Controller<"process">
 * that is also thenable, so the spec call shape works:
 *
 *   await runtime.exec("apk add curl jq sqlite");      // string -> Script data
 *   const p = runtime.exec(sh`jq -c ${filter} /data/f.json`);
 *   await p.pause();  // SIGSTOP to the process group
 *   const { stdout } = await p;
 *
 * Awaiting a Process resolves with its ExecResult on exit 0. On a non-zero exit
 * or a signal it rejects with ExecError (the result is on `error.result`).
 * With `{ reject: false }` it resolves with the ExecResult in every case.
 *
 * `runtime.exec` is both the call and the namespace:
 *
 *   runtime.exec("ls /");                 // -> Process
 *   runtime.exec.list();                  // every Process
 *   runtime.exec.get("process:abc");
 */
import type { CommandInput } from "../core/command.ts";
import type { Controller, ControllerId, Listener, Signal, Snapshot, Unsubscribe } from "../core/controller.ts";
import type { ExecSpec } from "../core/ops.ts";

export interface ExecResult {
  readonly exitCode: number | null;
  readonly signal: Signal | null;
  readonly stdout: string;
  readonly stderr: string;
  /** True when a stream exceeded `maxBuffer`; events still carried everything. */
  readonly truncated: boolean;
  readonly durationMs: number;
}

export type ExecOptions = Omit<ExecSpec, "command" | "reject"> & {
  /**
   * Default true: awaiting the Process rejects with ExecError on a non-zero exit
   * or a signal. false: it resolves with the ExecResult instead.
   */
  readonly reject?: boolean;
  /** Default true. false creates the controller `idle`; call `start()`. */
  readonly start?: boolean;
  readonly parent?: ControllerId;
};

export interface Process extends Controller<"process">, PromiseLike<ExecResult> {
  /** Live output. Same data as `process.output` events for this id. */
  readonly output: (listener: (stream: "stdout" | "stderr", text: string) => void) => Unsubscribe;
  /** Send any signal. pause/resume/cancel are the structured forms. */
  readonly signal: (signal: Signal) => Promise<Snapshot<"process">>;
}

/** `runtime.exec`: callable (starts a Process) and a namespace over every Process. */
export type ExecController = ((command: CommandInput, options?: ExecOptions) => Process) & {
  readonly get: (id: ControllerId<"process">) => Process | undefined;
  readonly list: () => readonly Process[];
  readonly observe: (listener: Listener<readonly Snapshot<"process">[]>) => Unsubscribe;
};

/** Thrown (as a rejection) when an awaited Process exits non-zero or by signal and `reject` is not false. */

export class ExecError extends Error {
  readonly result: ExecResult;
  readonly id: ControllerId<"process">;
  constructor(id: ControllerId<"process">, result: ExecResult) {
    super(`process ${id} exited with ${result.signal ?? result.exitCode}`);
    this.id = id;
    this.result = result;
  }
}
