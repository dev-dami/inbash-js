/**
 * ProcessController: one guest process as a Controller<"process"> that is also
 * thenable (see ../process.ts for the public contract).
 *
 *   start   spawn: render once + RUN (Guest.spawn); waits for PID, an exit, or a cancel
 *   pause   SIG STOP (process group)
 *   resume  SIG CONT
 *   cancel  SIG TERM (+ CONT when paused, so the pending TERM is delivered),
 *           then SIG KILL after graceMs if no EXIT came. Cancel resolves once the
 *           TERM is sent and `cancelled` is committed; the EXIT lands later as detail.
 *
 * Output: each bulk chunk is UTF-8 decoded per stream (streaming decoder) and
 * committed as a `process.output` event; the ExecResult keeps up to maxBuffer
 * raw bytes per stream and sets `truncated` past that.
 *
 * A throwing output listener is reported (reportError / console.error) and
 * skipped; it never blocks later listeners or the result. A truncated buffer is
 * cut back to a UTF-8 character boundary.
 *
 * Exit: 0 -> succeeded; non-zero or signal -> failed (code "exit" | "signal" |
 * "timeout"); a process past timeoutMs is always failed "timeout", even on exit 0; while a cancel is requested -> the cancel commits `cancelled`.
 * `down()` (REAP, restore, machine gone) settles a live process as failed,
 * signal KILL, code "machine-down", and ignores any later exit.
 */
import type { Command } from "../../core/command.ts";
import { describe, render as renderCommand, script } from "../../core/command.ts";
import type { Trust } from "../../core/ops.ts";
import { isTerminal, serializeError } from "../../core/controller.ts";
import type { Caps, ControllerId, ProcessDetail, SerializedError, Signal, Snapshot, Unsubscribe, Verb } from "../../core/controller.ts";
import { ControllerMachine } from "../../core/machine.ts";
import type { PendingEvent, StateWriter } from "../../core/state.ts";
import type { Guest, GuestExit, SpawnHandle } from "../../kernel/guest.ts";
import { PID_WAIT_MS } from "../machine/gate.ts";
import { ExecError, type ExecResult, type Process } from "../process.ts";

export const PROCESS_CAPS: Caps<"process"> = { start: "spawn", pause: "SIGSTOP", resume: "SIGCONT", cancel: "SIGTERM-then-SIGKILL" };

export const DEFAULT_MAX_BUFFER: number = 1024 * 1024;
export const DEFAULT_GRACE_MS: number = 2000;

type Stream = "stdout" | "stderr";
type OutputListener = (stream: Stream, text: string) => void;

export interface ProcessInit {
  /** Guest-side id, `[a-z0-9]{1,32}`; the controller id is `process:<guestId>`. */
  readonly guestId: string;
  readonly command: Command;
  /** Passed to Guest.spawn. Default "agent" (§11). */
  readonly trust?: Trust;
  readonly parent?: ControllerId | null;
  readonly label?: string;
  readonly reject?: boolean;
  readonly maxBuffer?: number;
  readonly graceMs?: number;
  readonly timeoutMs?: number;
}

export interface ProcessDeps {
  readonly state: StateWriter;
  readonly guest: Guest;
  readonly now: () => number;
  /** The kernel's process caps (`processCaps(adapter.caps)`). Default PROCESS_CAPS (v86). */
  readonly caps?: Caps<"process">;
}

interface Capture {
  readonly chunks: Uint8Array[];
  bytes: number;
  truncated: boolean;
  /** Bytes received in total (also uncommitted ones split inside a UTF-8 sequence). */
  received: number;
  readonly decoder: TextDecoder;
}

const EMPTY_DETAIL: ProcessDetail = {
  pid: null,
  exitCode: null,
  signal: null,
  stdoutBytes: 0,
  stderrBytes: 0,
  startedAt: null,
  endedAt: null,
};

const capture = (): Capture => ({ chunks: [], bytes: 0, truncated: false, received: 0, decoder: new TextDecoder() });

export class ProcessController extends ControllerMachine<"process"> implements Process {
  readonly guestId: string;
  readonly output: (listener: OutputListener) => Unsubscribe;
  readonly signal: (signal: Signal) => Promise<Snapshot<"process">>;
  readonly #deps: ProcessDeps;
  readonly #command: Command;
  readonly #trust: Trust;
  readonly #reject: boolean;
  readonly #maxBuffer: number;
  readonly #graceMs: number;
  readonly #timeoutMs: number | undefined;
  readonly #listeners = new Set<OutputListener>();
  readonly #out: Record<Stream, Capture> = { stdout: capture(), stderr: capture() };
  readonly #result: Promise<ExecResult>;
  #settleResult!: (result: ExecResult) => void;
  #settled = false;
  #handle: SpawnHandle | null = null;
  #startedAt: number | null = null;
  #cancelRequested = false;
  #timedOut = false;
  #killTimer: ReturnType<typeof setTimeout> | null = null;
  #timeoutTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(deps: ProcessDeps, init: ProcessInit) {
    super(deps.state, {
      id: `process:${init.guestId}`,
      kind: "process",
      caps: deps.caps ?? PROCESS_CAPS,
      parent: init.parent ?? null,
      label: init.label ?? describe(init.command),
      command: init.command,
      detail: EMPTY_DETAIL,
    });
    this.#deps = deps;
    this.guestId = init.guestId;
    this.#command = init.command;
    this.#trust = init.trust ?? "agent";
    this.#reject = init.reject ?? true;
    this.#maxBuffer = init.maxBuffer ?? DEFAULT_MAX_BUFFER;
    this.#graceMs = init.graceMs ?? DEFAULT_GRACE_MS;
    this.#timeoutMs = init.timeoutMs;
    this.#result = new Promise<ExecResult>((resolve) => (this.#settleResult = resolve));
    this.output = (listener) => {
      this.#listeners.add(listener);
      return () => {
        this.#listeners.delete(listener);
      };
    };
    this.signal = async (signal) => {
      if (signal === "STOP") return this.pause();
      if (signal === "CONT") return this.resume();
      await this.#send(signal);
      return this.inspect();
    };
  }

  /** Awaiting resolves with the ExecResult on success (or always with `reject: false`), else rejects ExecError. */
  then<A = ExecResult, B = never>(
    onfulfilled?: ((value: ExecResult) => A | PromiseLike<A>) | null,
    onrejected?: ((reason: unknown) => B | PromiseLike<B>) | null,
  ): Promise<A | B> {
    return this.#result
      .then((result) => (this.#reject && this.inspect().status !== "succeeded" ? Promise.reject(new ExecError(this.id, result)) : result))
      .then(onfulfilled, onrejected);
  }

  /** Settle as failed with `error` (e.g. the exec op was rejected). No-op once settled. */
  fail(error: unknown): void {
    if (this.#settled) return;
    this.#end(null, serializeError(error), {}, []);
  }

  /** The machine went away (REAP, restore, destroy): failed, signal KILL, code machine-down. */
  down(message = "the machine went down"): void {
    if (this.#settled) return;
    const error: SerializedError = { name: "ControllerError", code: "machine-down", message };
    this.#end({ exitCode: null, signal: "KILL" }, error, {}, []);
  }

  protected async effect(verb: Verb, _reason: string | null, signal: AbortSignal): Promise<void> {
    if (verb === "start") return this.#spawn(signal);
    if (verb === "pause") return this.#send("STOP");
    if (verb === "resume") return this.#send("CONT");
    this.#cancelRequested = true;
    // Never spawned: nothing to signal; settle the result (the cancel commits the status).
    if (this.#handle === null) this.#end(null, null, {}, []);
    else await this.#terminate();
  }

  /**
   * An agent run without a `cwd` starts in its private `$TMPDIR`, not the shared /tmp the guest
   * agent leaves it in. The command is re-rendered behind a `cd`; the Process keeps the original
   * for its label and audit. An explicit `cwd` and app runs are untouched.
   */
  #spawnCommand(): Command {
    const c = this.#command;
    if (this.#trust !== "agent" || c.cwd !== undefined) return c;
    return script(`cd -- "$TMPDIR" || exit\n${renderCommand(c)}`, c.stdin === undefined ? {} : { stdin: c.stdin });
  }

  async #spawn(signal: AbortSignal): Promise<void> {
    let handle: SpawnHandle;
    try {
      handle = this.#deps.guest.spawn({ id: this.guestId, command: this.#spawnCommand(), trust: this.#trust });
    } catch (error) {
      this.#end(null, { ...serializeError(error), code: "spawn" }, {}, []);
      return;
    }
    this.#handle = handle;
    this.#startedAt = this.#deps.now();
    handle.onOutput((stream, bytes) => this.#onOutput(stream, bytes));
    handle.exit.then(
      (exit) => this.#onExit(exit),
      (error: unknown) => this.#end(null, { ...serializeError(error), code: "spawn" }, {}, []),
    );
    if (this.#timeoutMs !== undefined) {
      this.#timeoutTimer = setTimeout(() => {
        this.#timeoutTimer = null;
        this.#timedOut = true;
        void this.#terminate();
      }, this.#timeoutMs);
    }
    const pid = await new Promise<number | null>((resolve, reject) => {
      const aborted = (): void => {
        this.#cancelRequested = true;
        reject(signal.reason);
      };
      if (signal.aborted) return aborted();
      signal.addEventListener("abort", aborted, { once: true });
      const done = (value: number | null): void => {
        signal.removeEventListener("abort", aborted);
        resolve(value);
      };
      handle.pid.then(done, () => done(null));
      void this.#result.then(() => done(null));
    });
    if (pid !== null && !this.#settled) {
      this.update({ detail: { ...this.inspect().detail, pid, startedAt: this.#startedAt } }, [{ type: "process.spawned", data: { pid } }]);
    }
  }

  /** SIG to the process group; commits `process.signalled` once the guest acknowledged it (even after the exit it caused). */
  async #send(signal: Signal): Promise<void> {
    const handle = this.#handle;
    if (handle === null || this.#settled) return;
    // A SIG before the PID frame finds no process group in the guest: wait for the
    // PID (or the exit; then there is nothing left to signal). After PID_WAIT_MS it
    // is sent anyway and the guest (or gate) decides.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const ready = await Promise.race([
      handle.pid.then(() => "pid" as const, () => "pid" as const),
      this.#result.then(() => "settled" as const),
      new Promise<"timeout">((resolve) => (timer = setTimeout(() => resolve("timeout"), PID_WAIT_MS))),
    ]);
    clearTimeout(timer);
    if (ready === "settled" || this.#settled) return;
    await this.#deps.guest.signal(this.guestId, signal);
    // Recorded even if the signal already ended the process: the guest acknowledged it.
    this.update({}, [{ type: "process.signalled", data: { signal } }]);
  }

  /** TERM (+CONT if stopped), KILL after graceMs. Never throws: cancel must always commit. */
  async #terminate(): Promise<void> {
    if (this.#handle === null || this.#settled) return;
    const wasPaused = this.inspect().status === "paused";
    try {
      await this.#send("TERM");
      if (wasPaused) await this.#send("CONT");
    } catch {
      // The process may already be gone; the KILL timer and EXIT settle it.
    }
    if (this.#settled || this.#killTimer !== null) return;
    this.#killTimer = setTimeout(() => {
      this.#killTimer = null;
      if (!this.#settled) void this.#send("KILL").catch(() => {});
    }, this.#graceMs);
  }

  #onOutput(stream: Stream, bytes: Uint8Array): void {
    if (this.#settled) return;
    const c = this.#out[stream];
    const offset = c.received;
    c.received += bytes.length;
    const room = this.#maxBuffer - c.bytes;
    if (bytes.length <= room) {
      c.chunks.push(bytes.slice());
      c.bytes += bytes.length;
    } else {
      if (room > 0) c.chunks.push(bytes.slice(0, room));
      c.bytes += Math.max(0, room);
      c.truncated = true;
    }
    this.#emit(stream, c.decoder.decode(bytes, { stream: true }), offset);
  }

  #emit(stream: Stream, text: string, offset: number): void {
    if (text === "") return;
    const detail = { ...this.inspect().detail, stdoutBytes: this.#out.stdout.received, stderrBytes: this.#out.stderr.received };
    this.update({ detail }, [{ type: "process.output", data: { stream, text, offset } }]);
    for (const listener of [...this.#listeners]) {
      try {
        listener(stream, text);
      } catch (error) {
        reportListenerError(error);
      }
    }
  }

  #onExit(exit: GuestExit): void {
    if (this.#settled) return;
    // Flushing the decoders must never keep the result from settling.
    try {
      for (const stream of ["stdout", "stderr"] as const) {
        const c = this.#out[stream];
        this.#emit(stream, c.decoder.decode(), c.received);
      }
    } catch (error) {
      reportListenerError(error);
    }
    // A timed-out process is always failed, even if it exited 0 after the TERM.
    const ok = exit.exitCode === 0 && exit.signal === null && !this.#timedOut;
    const code = this.#timedOut ? "timeout" : exit.signal !== null ? "signal" : "exit";
    const error: SerializedError | null = ok
      ? null
      : { name: "ExecError", code, message: `process ${this.id} exited with ${exit.signal ?? exit.exitCode}` };
    this.#end(exit, error, {}, []);
  }

  /**
   * The single settle point: commit exit detail (+ `process.exited` when there is
   * an exit), the terminal status unless a cancel owns it, then resolve the result.
   */
  #end(exit: GuestExit | null, error: SerializedError | null, patch: Partial<ProcessDetail>, events: readonly PendingEvent[]): void {
    if (this.#settled) return;
    this.#settled = true;
    if (this.#killTimer !== null) clearTimeout(this.#killTimer);
    if (this.#timeoutTimer !== null) clearTimeout(this.#timeoutTimer);
    const now = this.#deps.now();
    const before = this.inspect();
    const startedAt = this.#startedAt;
    const durationMs = startedAt === null ? 0 : Math.max(0, now - startedAt);
    const exitCode = exit?.exitCode ?? null;
    const signal = exit?.signal ?? null;
    const detail: ProcessDetail = { ...before.detail, ...patch, startedAt, exitCode, signal, endedAt: now };
    const all: PendingEvent[] = [...events];
    if (exit !== null) all.push({ type: "process.exited", data: { exitCode, signal, durationMs } });
    // A requested cancel commits `cancelled` itself; a machine-down always fails.
    const cancelOwns = this.#cancelRequested && error?.code !== "machine-down";
    if (isTerminal(before.status) || cancelOwns) {
      if (all.length > 0) this.update({ detail }, all);
    } else {
      const ok = exit !== null && exitCode === 0 && signal === null && !this.#timedOut;
      this.finish(ok ? "succeeded" : "failed", error, { detail }, all);
    }
    this.#settleResult({
      exitCode,
      signal,
      stdout: decode(this.#out.stdout),
      stderr: decode(this.#out.stderr),
      truncated: this.#out.stdout.truncated || this.#out.stderr.truncated,
      durationMs,
    });
  }
}

/** Decode the kept bytes; a truncated buffer is first cut back to a UTF-8 character boundary. */
function decode(c: Capture): string {
  const bytes = new Uint8Array(c.bytes);
  let at = 0;
  for (const chunk of c.chunks) {
    bytes.set(chunk, at);
    at += chunk.length;
  }
  return new TextDecoder().decode(c.truncated ? bytes.subarray(0, completeLength(bytes)) : bytes);
}

/** Length of `bytes` without a trailing incomplete UTF-8 sequence. */
function completeLength(bytes: Uint8Array): number {
  const n = bytes.length;
  for (let back = 1; back <= Math.min(3, n); back++) {
    const b = bytes[n - back]!;
    if ((b & 0xc0) === 0x80) continue; // continuation byte: keep looking for the lead
    const need = b >= 0xf0 ? 4 : b >= 0xe0 ? 3 : b >= 0xc0 ? 2 : 1;
    return back < need ? n - back : n;
  }
  return n;
}

function reportListenerError(error: unknown): void {
  const report = (globalThis as { reportError?: (e: unknown) => void }).reportError;
  if (typeof report === "function") report(error);
  else console.error(error);
}
