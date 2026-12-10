/**
 * Guest: the agent protocol over a KernelDriver. Controllers depend on this
 * interface only. Two implementations:
 *  - `agentGuest(driver)`: talks to `inbashd`, a BusyBox sh script in the image
 *    started by inittab on ttyS0 (replaces the spike's getty autologin).
 *  - `TestGuest` (inbash/testing): a scripted test double for controller unit tests.
 *
 * Wire protocol v1. Everything travels on ttyS0 (no 9p in the image). The tty is
 * put in `stty -echo -onlcr` (proven in the spike). Payloads are base64 so no
 * quoting, newline or control byte ever reaches the line discipline raw.
 *
 *   host -> guest (one line each)
 *     RUN <id> <b64 script> [<b64 stdin>]   write /tmp/inbash/p/<id>/cmd.sh, then
 *                                            setsid sh cmd.sh <in >out 2>err &
 *     SIG <id> <SIGNAL>                     kill -<SIGNAL> -<pgid>
 *     PUT <id> <b64 path> <b64 chunk> <last:0|1>   write a file (chunked, <= 2 KiB raw)
 *     RES <n> <b64 json>                    reply to guest RPC n
 *     PING <nonce> <epochSeconds>           handshake; agent also runs `date -s @epoch`
 *     REAP                                  KILL every process group the agent started
 *
 *   guest -> host (prefix "\x1eINB1 "; one writer: the agent's emitter loop, fed by a
 *   FIFO; every producer writes one line < PIPE_BUF so FIFO writes are atomic)
 *     READY <agentVersion>                  first line after cold boot
 *     PONG <nonce> <running ids, comma sep or ->
 *     PID <id> <pid>
 *     OUT <id> <1|2> <offset> <b64 chunk>   new bytes of out/err; tailer polls every 50 ms
 *     EXIT <id> <code>                      after the final OUT flush; code = $? (128+n on signal n)
 *     RPC <n> <b64 json>                    a call from the in-guest `inbash` CLI
 *     ERR <id|-> <b64 message>
 *
 * stdout and stderr are separate files in guest tmpfs, so streams never merge
 * (the spike's tty capture merged them). Order *between* the two streams is only
 * chunk-accurate. Exact bytes are recoverable until the agent deletes the dir
 * (on `REAP` or 60 s after EXIT is acknowledged).
 *
 * Non-prefixed lines (kernel log; the cmdline keeps the spike's
 * `console=ttyS0 quiet loglevel=1`) are dropped and counted as `noise`.
 */
import type { Command } from "../core/command.ts";
import type { Signal, Unsubscribe } from "../core/controller.ts";
import type { Json } from "../core/ops.ts";
import type { KernelDriver } from "./driver.ts";

export const FRAME_PREFIX = "\x1eINB1 ";
export const AGENT_PROTOCOL = 1;
/** Max raw bytes per OUT/PUT chunk (base64 line stays < PIPE_BUF = 4096). */
export const CHUNK_BYTES = 2048;

export interface SpawnRequest {
  /** Host-chosen id, `[a-z0-9]{1,32}`. */
  readonly id: string;
  /** Rendered (quoted) by the Guest with `render()` right before RUN. */
  readonly command: Command;
}

export interface GuestExit {
  readonly exitCode: number | null;
  readonly signal: Signal | null;
}

export interface SpawnHandle {
  readonly id: string;
  readonly pid: Promise<number>;
  readonly exit: Promise<GuestExit>;
  readonly onOutput: (listener: (stream: "stdout" | "stderr", bytes: Uint8Array, offset: number) => void) => Unsubscribe;
}

/** A call from the in-guest `inbash` CLI. Becomes an Op with origin `guest:<processId>`. */
export type GuestRpc =
  | { readonly call: "store.get"; readonly ns: string; readonly key: string }
  | { readonly call: "store.set"; readonly ns: string; readonly key: string; readonly value: Json; readonly ttl?: number }
  | { readonly call: "store.delete"; readonly ns: string; readonly key: string }
  | { readonly call: "store.list"; readonly ns: string; readonly prefix?: string }
  | {
      readonly call: "net.fetch";
      readonly url: string;
      readonly method: string;
      readonly headers: readonly (readonly [string, string])[];
      readonly body?: string;
    };

export interface GuestRpcCall {
  readonly n: number;
  /** Process id from the CLI's INBASH_PROC env (set by the agent on RUN), else null. */
  readonly from: string | null;
  readonly rpc: GuestRpc;
}

export type GuestRpcResult =
  | { readonly ok: true; readonly value: Json }
  | { readonly ok: false; readonly code: string; readonly message: string };

export interface Handshake {
  readonly agentVersion: string;
  /** "cold" after READY; "restored" after PONG on a restored snapshot. */
  readonly via: "cold" | "restored";
  /** Process ids alive in a restored snapshot. The runtime REAPs them: a restore never resurrects a process. */
  readonly orphans: readonly string[];
}

export interface Guest {
  /** Cold: waits for READY. Restored: sends PING (sets guest clock), waits for PONG. */
  readonly handshake: (via: "cold" | "restored", timeoutMs?: number) => Promise<Handshake>;
  readonly spawn: (request: SpawnRequest) => SpawnHandle;
  readonly signal: (id: string, signal: Signal) => Promise<void>;
  readonly reap: () => Promise<void>;
  /** Write a file into the guest (chunked PUT). For app scripts like /app/search.js. */
  readonly put: (path: string, data: Uint8Array | string, mode?: number) => Promise<void>;
  readonly onRpc: (handler: (call: GuestRpcCall) => Promise<GuestRpcResult>) => Unsubscribe;
  readonly stats: () => { readonly frames: number; readonly noise: number; readonly running: number };
}

export function agentGuest(driver: KernelDriver): Guest {
  void driver;
  throw new Error("not implemented");
}
