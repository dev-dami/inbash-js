/**
 * Guest: the agent protocol over a KernelDriver. Controllers depend on this
 * interface only. Two implementations:
 *  - `agentGuest(driver)`: talks to `inbashd`, a BusyBox sh script in the image
 *    started by inittab on ttyS0 (replaces the spike's getty autologin).
 *  - `TestGuest` (@dev-dami/inbash/testing): a scripted test double for controller unit tests.
 *
 * Wire protocol v1. Control frames travel on ttyS0 (serial0); process output
 * travels on the bulk channel, virtio-console port 0 (guest /dev/hvc0, host
 * `KernelDriver.onBulk`). Both ttys are `stty raw -echo`. Control payloads are
 * base64 so no quoting, newline or control byte reaches the line discipline raw.
 * Why two channels [observed, v86 0.5.494, K1]: serial tops out at ~136 KiB/s of
 * payload (guest 8250 driver cost; host event cost ~1%), and a sh `read` loop
 * framing base64 lines managed ~4 KiB/s. hvc0 with 64 KiB dd writes moves
 * 1 MiB in ~0.85 s of guest time.
 *
 *   host -> guest (one line each)
 *     RUN <id> <b64 script> <b64 stdin|-> <app|agent>   write cmd.sh, then
 *                                            setsid sh cmd.sh <in >out 2>err &
 *                                            agent (card SEC): as a pool user inbN via su,
 *                                            RPCs via a per-run root relay (RPCA below);
 *                                            every process of that uid is killed at exit
 *     SIG <id> <SIGNAL>                     kill -<SIGNAL> -<pgid> (BusyBox kill takes no `--`)
 *     PUT <id> <b64 path> <b64 chunk> <last:0|1>   write a file (chunked, <= 2 KiB raw)
 *     RES <n> <b64 json>                    reply to guest RPC n
 *     PING <nonce> <epochSeconds>           handshake; agent also runs `date -s @epoch`
 *     REAP                                  KILL every process group the agent started,
 *                                            and each watcher with its children
 *   K1 additions: PUT takes an optional 6th field `<mode octal>` (applied on the last
 *   chunk) and an empty chunk is sent as `-`; SIG, PUT (every chunk) and REAP are
 *   answered with `ACK <id>` (REAP: `ACK reap`) or `ERR <id> ...`.
 *   K-RPC addition: replies longer than RES_INLINE base64 chars go as chunks
 *     RESC <n> <len> <last:0|1>\n<len base64 bytes>\n
 *                                            the agent reads exactly <len> bytes with
 *                                            `dd iflag=fullblock` (not sh `read`), appends
 *                                            to rpc/<n>.part, answers `ACK r<n>`; on last=1
 *                                            it renames the file to rpc/<n>.res. One chunk
 *                                            (<= RES_CHUNK) in flight per n, so the guest tty
 *                                            backlog stays bounded. Concatenated chunks are
 *                                            the base64 of the reply JSON (<= MAX_RPC_BYTES).
 *
 *   guest -> host (prefix "\x1eINB1 "; one writer: the agent's emitter loop, fed by a
 *   FIFO; every producer writes one line < PIPE_BUF so FIFO writes are atomic)
 *     READY <agentVersion>                  first line after cold boot
 *     PONG <nonce> <running ids, comma sep or -> <agentVersion>
 *     ACK <id>                              SIG/PUT/REAP done (K1 addition)
 *     PID <id> <pid>
 *     OUT (bulk channel, see below)
 *     EXIT <id> <code>                      after the final OUT flush; code = $? (128+n on signal n)
 *     RPC <n> <b64 json>                    legacy serial form of an RPC (still accepted;
 *                                            capped at one PIPE_BUF line). The CLI now sends
 *                                            RPCs on the bulk channel, see below.
 *     ERR <id|-> <b64 message>
 *
 *   guest -> host on the bulk channel (binary; writers serialize on a flock so a
 *   header and its payload are contiguous)
 *     "\x1eINB1 OUT <id> <1|2> <offset> <len>\n" then <len> raw bytes
 *                                            new bytes of out/err; tailer polls every 50 ms.
 *                                            Every OUT of a process is written before its
 *                                            EXIT, and the driver delivers both channels in
 *                                            arrival order, so OUT always precedes EXIT.
 *                                            K1-fix: <len> <= MAX_FRAME_BYTES (1 MiB); the
 *                                            agent splits larger flushes. The host treats a
 *                                            longer or malformed header as a desync: it drops
 *                                            it and scans for the next header line. REAP takes
 *                                            the bulk lock before killing watchers, and the host
 *                                            resets its bulk parser on `ACK reap` and on
 *                                            handshake, so a cut frame cannot stall later output.
 *     "\x1eINB1 RPC <n> <len>\n" then <len> bytes of JSON   (K-RPC) a call from the
 *                                            in-guest `inbash` CLI; n = its pid; JSON = GuestRpc
 *                                            plus `from` (INBASH_PROC or null). Written under the
 *                                            bulk lock, so concurrent callers never interleave and
 *                                            the host assembles each frame whole. <len> <=
 *                                            MAX_RPC_BYTES (8 MiB): the CLI refuses larger
 *                                            requests (exit 2); the host answers a larger header
 *                                            with a `too-large` error and resyncs as for OUT.
 *
 * stdout and stderr are separate files in guest tmpfs, so streams never merge
 * (the spike's tty capture merged them). Order *between* the two streams is only
 * chunk-accurate. Exact bytes are recoverable until the agent deletes the dir
 * (on `REAP` or 60 s after EXIT is acknowledged).
 *
 * Protocol v2 (agent VERSION 2, card BR): RPCs move to virtio-console port 1
 * (guest /dev/vport0p1, a plain virtio port; host `onBulk(l, 1)` / `bulkWrite(1, ...)`), raw bytes both ways,
 * no base64 and no jq in the guest. A frame is a fixed 32-byte header
 *   "INB2 <type 4> <tag %10s> <len %10s>\n"  then <len> payload bytes
 * (space-padded so ash never reads a zero-padded number as octal).
 *   RPCQ (guest -> host, tag = CLI pid): payload = NUL-terminated fields
 *        INBASH_PROC, argc, argv[0..argc-1], then the raw body (the `store set` value).
 *        The host maps argv to a GuestRpc (`rpcFromArgv`). len <= MAX_RPC_BYTES: the CLI
 *        refuses larger requests (exit 2); a larger header gets a too-large reply and its
 *        payload is skipped without allocating.
 *   RPCA (guest -> host, card SEC, an agent-trust run's CLI via its root relay): tag = a
 *        relay sequence number (>= 1e9, never a pid); payload = "<run id>\0" then an RPCQ
 *        payload. The run id is stamped by root: the call is attributed to it alone
 *        (`GuestRpcCall.run`), never to the CLI's own INBASH_PROC field.
 *   RPCR (host -> guest, same tag): payload = "<exit>\n" then bytes for the CLI's stdout
 *        (exit 0) or stderr (exit 1: "inbash: <code>: <message>\n"; exit 2: usage).
 * A header that does not parse is dropped up to the next 'I' (resync). The port-1 parser
 * resets with the port-0 one (`ACK reap`, handshake). The v1 RPC paths (bulk `RPC` frame on
 * port 0, `RES`/`RESC` replies) stay for agents that report VERSION 1.
 *
 * Non-prefixed lines (kernel log; the cmdline keeps the spike's
 * `console=ttyS0 quiet loglevel=1`) are dropped and counted as `noise`.
 */
import { render as renderCommand, type Command } from "../core/command.ts";
import type { Signal, Unsubscribe } from "../core/controller.ts";
import type { Json } from "../core/ops.ts";
import type { KernelDriver } from "./driver.ts";

export const FRAME_PREFIX = "\x1eINB1 ";
export const AGENT_PROTOCOL = 1;
/** Max raw bytes per PUT chunk (base64 line stays < PIPE_BUF = 4096). */
export const CHUNK_BYTES = 2048;
/** Max payload bytes of one bulk OUT frame; a longer header is treated as a desync. */
export const MAX_FRAME_BYTES: number = 1024 * 1024;
/** Max bytes of one RPC request JSON (bulk `RPC` frame) and of one reply JSON. Both sides enforce it. */
export const MAX_RPC_BYTES: number = 8 * 1024 * 1024;
/** Base64 chars per `RESC` reply chunk; the guest tty backlog stays below this (one chunk in flight). */
export const RES_CHUNK: number = 32 * 1024;
/** Replies up to this many base64 chars go as one `RES` line (sh `read` handles short lines fast). */
const RES_INLINE = 3000;
/** Max bytes of a bulk header line kept while scanning for a newline. */
const MAX_HEADER_BYTES = 512;

export interface SpawnRequest {
  /** Host-chosen id, `[a-z0-9]{1,32}`. */
  readonly id: string;
  /** Rendered (quoted) by the Guest with `render()` right before RUN. */
  readonly command: Command;
  /**
   * "agent": run as an unprivileged pool user; its RPCs arrive as RPCA stamped with this
   * id. "app" (default at this level): root, RPCs as RPCQ. The runtime always passes it.
   */
  readonly trust?: "agent" | "app";
}

export interface GuestExit {
  readonly exitCode: number | null;
  readonly signal: Signal | null;
  /** Set when the host settled the exit itself (e.g. "reaped": REAP killed it before EXIT arrived). */
  readonly reason?: string;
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
  /**
   * Agent-trust run that made the call, stamped by the guest's root relay (RPCA); equals
   * `from`. null or absent = the root queue (RPCQ / v1): an app-trust (root) process.
   */
  readonly run?: string | null;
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
  /** Capabilities this guest declares. Optional: an injected guest without it is trusted to support signals (V86_CAPS). */
  readonly caps?: import("./adapter.ts").Capabilities;
  /** Cold: waits for READY. Restored: sends PING (sets guest clock), waits for PONG. */
  readonly handshake: (via: "cold" | "restored", timeoutMs?: number) => Promise<Handshake>;
  readonly spawn: (request: SpawnRequest) => SpawnHandle;
  readonly signal: (id: string, signal: Signal) => Promise<void>;
  readonly reap: () => Promise<void>;
  /** Write a file into the guest (chunked PUT). For app scripts like /app/search.js. */
  readonly put: (path: string, data: Uint8Array | string, mode?: number) => Promise<void>;
  readonly onRpc: (handler: (call: GuestRpcCall) => Promise<GuestRpcResult>) => Unsubscribe;
  readonly stats: () => { readonly frames: number; readonly noise: number; readonly running: number };
  /** card FS: file operations as root over port 1 (protocol v2 agents). */
  readonly fs?: GuestFs;
}

export interface AgentGuestOptions {
  /** Command -> sh source for cmd.sh. Defaults to `render` from core/command.ts. */
  readonly render?: (command: Command) => string;
  /** How long a reply chunk, PUT chunk, SIG or REAP waits for the guest's ACK before rejecting. Default 60 000 ms. */
  readonly ackTimeoutMs?: number;
}

/** EXIT codes 128+n for these n are reported as a signal (ash cannot tell `exit 130` from SIGINT). */
const SIGNAL_NUMBERS: Readonly<Record<number, Signal>> = { 1: "HUP", 2: "INT", 9: "KILL", 15: "TERM" };

function bytesToB64(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i += 8192) s += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(s);
}

function b64ToBytes(b64: string): Uint8Array {
  const s = atob(b64);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

const utf8 = new TextEncoder();
const utf8d = new TextDecoder();

/** INB2 header bytes (protocol v2, port 1). */
export const INB2_HEADER_BYTES = 32;
const INB2_RPC = /^INB2 (RPCQ|RPCA|FSRD|FSRP|FSEV) ( *[0-9]{1,10}) ( *[0-9]{1,10})\n$/;
/** Largest FSWD payload the host sends (card FS); the guest stages FSRD chunks of this size too. */
export const FS_CHUNK: number = 4 * 1024 * 1024;

/**
 * card FS: host-initiated file operations on port 1, for trusted host code (`runtime.fs`).
 * They run as root in the guest. Frames (same 32-byte INB2 header, tag = a host sequence):
 *   FSRQ (host -> guest): "<verb> <argc>\n" then argc lines (no NUL or newline in any arg).
 *        Verbs: read p | stat p | list p | mkdir p rec mode | rm p rec force | rename a b |
 *        wbeg p mode mkdirp | wend | wabort | watch p | unwatch <watch tag>.
 *   FSWD (host -> guest): raw bytes appended to the temp file of write <tag> (between
 *        wbeg and wend; wend renames it over the target, so a write is atomic).
 *   FSRD (guest -> host): a chunk of a `read` reply's file bytes (<= FS_CHUNK).
 *   FSRP (guest -> host): the reply, "<exit>\n<body>" (exit 1: body = error code/message).
 *   FSEV (guest -> host, tag = the watch's tag): "<inotifyd letters>\t<dir>[\t<name>]".
 * wbeg, wabort and FSWD get no reply; every other FSRQ gets exactly one FSRP.
 */
export interface GuestFsReply {
  readonly exit: number;
  readonly body: Uint8Array;
}
export interface GuestFs {
  /** One FSRQ; resolves with its FSRP. FSRD chunks that precede it go to `onData`. */
  readonly call: (verb: string, args: readonly string[], onData?: (bytes: Uint8Array) => void) => Promise<GuestFsReply>;
  /** wbeg, FSWD per chunk (split at FS_CHUNK; the next chunk is pulled after the last is sent), wend. */
  readonly write: (path: string, mode: string, mkdirp: boolean, chunks: AsyncIterable<Uint8Array>) => Promise<GuestFsReply>;
  /** inotifyd on `path`: listener(letters, path) per event until stop(). */
  readonly watch: (
    path: string,
    listener: (letters: string, path: string) => void,
  ) => { readonly ready: Promise<GuestFsReply>; readonly stop: () => void };
}
const USAGE = [
  "usage: inbash store get <ns> <key>",
  "usage: inbash store set <ns> <key> [value] [--ttl <seconds>]   value (else stdin): JSON if it parses, else a string",
  "usage: inbash store delete <ns> <key>",
  "usage: inbash store list <ns> [prefix]",
  "usage: inbash fetch [-X METHOD] [-H 'Name: value']... [-d BODY] <url>",
  "",
].join("\n");

/** How the CLI prints a successful result (the v1 CLI's `finish`). */
type ReplyFormat = "value" | "none" | "body";

/**
 * argv (+ body: the `store set` value) of the in-guest `inbash` CLI -> GuestRpc, as the
 * v1 CLI built it with jq. null = usage error.
 */
export function rpcFromArgv(argv: readonly string[], body: Uint8Array): { readonly rpc: GuestRpc; readonly format: ReplyFormat } | null {
  const [cmd, ...a] = argv;
  if (cmd === "store") {
    const [sub, ...r] = a;
    if (sub === "get" && r.length === 2) return { rpc: { call: "store.get", ns: r[0]!, key: r[1]! }, format: "value" };
    if (sub === "delete" && r.length === 2) return { rpc: { call: "store.delete", ns: r[0]!, key: r[1]! }, format: "none" };
    if (sub === "list" && (r.length === 1 || r.length === 2)) {
      return { rpc: { call: "store.list", ns: r[0]!, ...(r.length === 2 ? { prefix: r[1]! } : {}) }, format: "value" };
    }
    if (sub === "set" && r.length >= 2) {
      // The CLI moved the value (arg or stdin) into the body; what is left is [--ttl <seconds>].
      const [ns, key, ...rest] = r;
      let ttl: number | undefined;
      if (rest.length > 0) {
        if (rest[0] !== "--ttl" || !/^[0-9]+$/.test(rest[1] ?? "")) return null;
        ttl = Number(rest[1]);
      }
      const text = utf8d.decode(body);
      let value: Json;
      try {
        value = JSON.parse(text) as Json;
      } catch {
        value = text.replace(/\n+$/, "");
      }
      return { rpc: { call: "store.set", ns: ns!, key: key!, value, ...(ttl === undefined ? {} : { ttl }) }, format: "none" };
    }
    return null;
  }
  if (cmd === "fetch") {
    let method = "GET";
    const headers: [string, string][] = [];
    let reqBody: string | undefined;
    let i = 0;
    for (; a.length - i > 1; i += 2) {
      const [flag, arg = ""] = [a[i], a[i + 1]];
      if (flag === "-X") method = arg;
      else if (flag === "-H") headers.push([arg.replace(/:.*$/s, ""), arg.replace(/^[^:]*: ?/, "")]);
      else if (flag === "-d") reqBody = arg;
      else break;
    }
    if (a.length - i !== 1) return null;
    return { rpc: { call: "net.fetch", url: a[i]!, method, headers, ...(reqBody === undefined ? {} : { body: reqBody }) }, format: "body" };
  }
  return null;
}

/** A GuestRpcResult as the CLI prints it: exit code and the bytes for stdout (0) or stderr. */
function formatReply(result: GuestRpcResult, format: ReplyFormat): { readonly exit: number; readonly text: string } {
  if (!result.ok) return { exit: 1, text: `inbash: ${result.code}: ${result.message}\n` };
  const v = result.value;
  if (format === "none") return { exit: 0, text: "" };
  if (format === "value") return { exit: 0, text: `${typeof v === "string" ? v : JSON.stringify(v)}\n` };
  if (v !== null && typeof v === "object" && !Array.isArray(v) && "body" in v) {
    const b = (v as { readonly body: Json }).body;
    return { exit: 0, text: typeof b === "string" ? b : JSON.stringify(b) };
  }
  return { exit: 0, text: JSON.stringify(v) };
}

/** One RPCR frame: header + "<exit>\n" + text, as one buffer (one bulkWrite, never interleaved). */
function rpcrFrame(tag: string, exit: number, text: string): Uint8Array {
  let payload = utf8.encode(`${exit}\n${text}`);
  if (payload.length > MAX_RPC_BYTES) payload = utf8.encode(`1\ninbash: too-large: reply of ${payload.length} bytes exceeds ${MAX_RPC_BYTES}\n`);
  const head = `INB2 RPCR ${tag.padStart(10)} ${String(payload.length).padStart(10)}\n`;
  const frame = new Uint8Array(INB2_HEADER_BYTES + payload.length);
  for (let k = 0; k < INB2_HEADER_BYTES; k++) frame[k] = head.charCodeAt(k);
  frame.set(payload, INB2_HEADER_BYTES);
  return frame;
}
const strToB64 = (s: string): string => bytesToB64(utf8.encode(s));
const b64ToStr = (b64: string): string => utf8d.decode(b64ToBytes(b64));

type OutputListener = (stream: "stdout" | "stderr", bytes: Uint8Array, offset: number) => void;

interface Proc {
  readonly id: string;
  readonly resolvePid: (pid: number) => void;
  readonly resolveExit: (exit: GuestExit) => void;
  readonly fail: (e: Error) => void;
  /** Settle as killed by REAP: exit {exitCode: null, signal: "KILL", reason: "reaped"}. */
  readonly reap: () => void;
  readonly listeners: Set<OutputListener>;
  /** OUT chunks received before the first listener attached. */
  backlog: [stream: "stdout" | "stderr", bytes: Uint8Array, offset: number][] | null;
}

interface Waiter {
  readonly resolve: () => void;
  readonly reject: (e: Error) => void;
}

export function agentGuest(driver: KernelDriver, options?: AgentGuestOptions): Guest {
  const render = options?.render ?? renderCommand;
  const procs = new Map<string, Proc>();
  const acks = new Map<string, Waiter[]>();
  const pongs = new Map<string, (ids: string[], version: string) => void>();
  let ready: string | null = null;
  let onReady: ((version: string) => void) | null = null;
  let rpcHandler: ((call: GuestRpcCall) => Promise<GuestRpcResult>) | null = null;
  let frames = 0;
  let noise = 0;
  let buffer = "";
  let putSeq = 0;

  const send = (line: string): void => driver.serialWrite(line + "\n");

  const settleAck = (id: string, error: Error | null): boolean => {
    const queue = acks.get(id);
    const w = queue?.shift();
    if (!w) return false;
    if (queue?.length === 0) acks.delete(id);
    if (error) w.reject(error);
    else w.resolve();
    return true;
  };

  const ackTimeoutMs = options?.ackTimeoutMs ?? 60_000;
  const expectAck = (id: string, line: string): Promise<void> =>
    new Promise<void>((resolve, reject) => {
      const queue = acks.get(id) ?? [];
      const timer = setTimeout(() => {
        const q = acks.get(id);
        const at = q?.indexOf(waiter) ?? -1;
        if (q === undefined || at < 0) return;
        q.splice(at, 1);
        if (q.length === 0) acks.delete(id);
        reject(new Error(`no ACK for ${id} within ${ackTimeoutMs} ms`));
      }, ackTimeoutMs);
      (timer as { unref?: () => void }).unref?.();
      const waiter: Waiter = {
        resolve: () => {
          clearTimeout(timer);
          resolve();
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      };
      queue.push(waiter);
      acks.set(id, queue);
      send(line);
    });

  // Short replies: one RES line. Long ones: RESC chunks, each acked (`ACK r<n>`) before the next.
  const reply = async (n: string, result: GuestRpcResult): Promise<void> => {
    let bytes = utf8.encode(JSON.stringify(result));
    if (bytes.length > MAX_RPC_BYTES) {
      const tooLarge: GuestRpcResult = { ok: false, code: "too-large", message: `reply of ${bytes.length} bytes exceeds ${MAX_RPC_BYTES}` };
      bytes = utf8.encode(JSON.stringify(tooLarge));
    }
    const b64 = bytesToB64(bytes);
    if (b64.length <= RES_INLINE) return send(`RES ${n} ${b64}`);
    for (let o = 0; o < b64.length; o += RES_CHUNK) {
      const part = b64.slice(o, o + RES_CHUNK);
      await expectAck(`r${n}`, `RESC ${n} ${part.length} ${o + RES_CHUNK >= b64.length ? 1 : 0}\n${part}`);
    }
  };

  const answerRpc = async (n: string, json: () => string): Promise<void> => {
    let result: GuestRpcResult;
    try {
      const { from, ...rpc } = JSON.parse(json()) as GuestRpc & { from?: string | null };
      const call: GuestRpcCall = { n: Number(n), from: from ?? null, rpc: rpc as GuestRpc };
      result = rpcHandler ? await rpcHandler(call) : { ok: false, code: "no-handler", message: "no RPC handler registered" };
    } catch (e) {
      result = { ok: false, code: "host-error", message: e instanceof Error ? e.message : String(e) };
    }
    await reply(n, result);
  };

  const onFrame = (f: readonly string[]): void => {
    frames++;
    const [kind, a = "", b = "", c = "", d = ""] = f;
    switch (kind) {
      case "READY":
        ready = a;
        onReady?.(a);
        return;
      case "PONG": {
        const cb = pongs.get(a);
        if (cb) {
          pongs.delete(a);
          cb(b === "" || b === "-" ? [] : b.split(","), c || (ready ?? ""));
        }
        return;
      }
      case "PID":
        procs.get(a)?.resolvePid(Number(b));
        return;
      case "EXIT": {
        const p = procs.get(a);
        if (!p) return;
        procs.delete(a);
        const code = Number(b);
        const sig = code > 128 ? SIGNAL_NUMBERS[code - 128] : undefined;
        p.resolveExit(sig ? { exitCode: null, signal: sig } : { exitCode: code, signal: null });
        return;
      }
      case "ACK":
        if (a === "reap") reaped();
        settleAck(a, null);
        return;
      case "ERR": {
        const error = new Error(`inbashd: ${b ? b64ToStr(b) : "agent error"}`);
        if (settleAck(a, error)) return;
        const p = procs.get(a);
        if (p) {
          procs.delete(a);
          p.fail(error);
        }
        return;
      }
      case "RPC":
        // Protocol v1 serial form (one line, < PIPE_BUF); the CLI now sends RPCs on the bulk channel.
        answerRpc(a, () => b64ToStr(b)).catch(() => {});
        return;
      default:
        noise++;
    }
  };

  // REAP killed every process the agent started: settle what never got an EXIT.
  const reaped = (): void => {
    resetBulk();
    const killed = [...procs.values()];
    procs.clear();
    for (const p of killed) p.reap();
  };

  driver.onSerial((chunk) => {
    buffer += chunk;
    let nl: number;
    while ((nl = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, nl);
      buffer = buffer.slice(nl + 1);
      const at = line.indexOf(FRAME_PREFIX);
      if (at < 0) {
        if (line.trim() !== "") noise++;
        continue;
      }
      onFrame(line.slice(at + FRAME_PREFIX.length).split(" "));
    }
  });

  // Bulk channel: "<prefix>OUT <id> <1|2> <offset> <len>\n" then <len> raw bytes.
  // Payload pieces are delivered as they arrive, with their own offsets.
  // "<prefix>RPC <n> <len>\n" then <len> bytes of request JSON, assembled whole.
  let head = "";
  let body: { id: string; stream: "stdout" | "stderr"; offset: number; left: number } | null = null;
  let rpcBody: { n: string; bytes: Uint8Array; got: number } | null = null;
  function resetBulk(): void {
    head = "";
    body = null;
    rpcBody = null;
    h2n = 0;
    q2 = null;
    // REAP removed every fs temp/state file and watcher in the guest: settle what waits on them.
    for (const p of fsPending.values()) p.reject(new Error("fs: the guest agent was reset"));
    fsPending.clear();
    fsWatch.clear();
  }
  const isCount = (s: string | undefined): boolean => s !== undefined && /^[0-9]{1,10}$/.test(s);
  const deliver = (id: string, stream: "stdout" | "stderr", bytes: Uint8Array, offset: number): void => {
    const p = procs.get(id);
    if (!p) return;
    if (p.backlog) p.backlog.push([stream, bytes, offset]);
    else for (const l of p.listeners) l(stream, bytes, offset);
  };
  driver.onBulk((bytes) => {
    let i = 0;
    while (i < bytes.length) {
      if (body) {
        const n = Math.min(body.left, bytes.length - i);
        deliver(body.id, body.stream, bytes.subarray(i, i + n), body.offset);
        body.offset += n;
        body.left -= n;
        i += n;
        if (body.left === 0) body = null;
        continue;
      }
      if (rpcBody) {
        const r = rpcBody;
        const n = Math.min(r.bytes.length - r.got, bytes.length - i);
        r.bytes.set(bytes.subarray(i, i + n), r.got);
        r.got += n;
        i += n;
        if (r.got === r.bytes.length) {
          rpcBody = null;
          answerRpc(r.n, () => utf8d.decode(r.bytes)).catch(() => {});
        }
        continue;
      }
      const nl = bytes.indexOf(10, i);
      const end = nl < 0 ? bytes.length : nl;
      for (let k = i; k < end; k++) head += String.fromCharCode(bytes[k] as number);
      if (head.length > MAX_HEADER_BYTES) {
        // Not a header (payload bytes after a desync): keep only a possible header start.
        const at = head.lastIndexOf(FRAME_PREFIX[0] as string);
        head = at >= 0 && head.length - at <= MAX_HEADER_BYTES ? head.slice(at) : "";
      }
      if (nl < 0) return;
      i = nl + 1;
      const line = head;
      head = "";
      const at = line.indexOf(FRAME_PREFIX);
      const [kind, id = "", stream, offset, len] = at < 0 ? [] : line.slice(at + FRAME_PREFIX.length).split(" ");
      const left = Number(len);
      if (kind === "RPC" && isCount(id) && isCount(stream) && offset === undefined) {
        const size = Number(stream);
        if (size > MAX_RPC_BYTES) {
          // Refuse without reading: the payload is scanned as noise until the next header.
          noise++;
          reply(id, { ok: false, code: "too-large", message: `request of ${size} bytes exceeds ${MAX_RPC_BYTES}` }).catch(() => {});
          continue;
        }
        frames++;
        rpcBody = { n: id, bytes: new Uint8Array(size), got: 0 };
        if (size === 0) {
          rpcBody = null;
          answerRpc(id, () => "").catch(() => {});
        }
        continue;
      }
      if (kind !== "OUT" || (stream !== "1" && stream !== "2") || !isCount(offset) || !isCount(len) || left > MAX_FRAME_BYTES) {
        // Noise, or a forged/cut header: drop it and resync on the next header line.
        noise++;
        continue;
      }
      frames++;
      if (left > 0) body = { id, stream: stream === "2" ? "stderr" : "stdout", offset: Number(offset), left };
    }
  });

  // Port 1 (protocol v2): INB2 RPCQ frames. `q2.bytes` null = a too-large payload being skipped.
  const h2 = new Uint8Array(INB2_HEADER_BYTES);
  let h2n = 0;
  let q2: { tag: string; type: string; stamped: boolean; bytes: Uint8Array | null; got: number; len: number } | null = null;

  // card FS (see GuestFs): pending FSRQ replies and live watches, by tag.
  let fsTag = 0;
  const fsPending = new Map<
    string,
    { readonly onData?: (bytes: Uint8Array) => void; readonly resolve: (r: GuestFsReply) => void; readonly reject: (e: Error) => void }
  >();
  const fsWatch = new Map<string, (letters: string, path: string) => void>();
  /** Header and payload as two bulkWrites issued in the same tick: written contiguously (call order). */
  const fsFrame = (type: string, tag: string, payload: Uint8Array): Promise<void> => {
    const head = driver.bulkWrite(1, utf8.encode(`INB2 ${type} ${tag.padStart(10)} ${String(payload.length).padStart(10)}\n`));
    return payload.length === 0 ? head : Promise.all([head, driver.bulkWrite(1, payload)]).then(() => undefined);
  };
  const fsSend = (tag: string, verb: string, args: readonly string[]): Promise<void> => {
    for (const a of args) if (/[\n\0]/.test(a)) throw new Error(`fs: argument contains NUL or newline: ${JSON.stringify(a)}`);
    return fsFrame("FSRQ", tag, utf8.encode(`${verb} ${args.length}\n${args.map((a) => `${a}\n`).join("")}`));
  };
  const fsAwait = (tag: string, onData?: (bytes: Uint8Array) => void): Promise<GuestFsReply> =>
    new Promise<GuestFsReply>((resolve, reject) => fsPending.set(tag, { ...(onData ? { onData } : {}), resolve, reject }));
  const fsCall = (tag: string, verb: string, args: readonly string[], onData?: (bytes: Uint8Array) => void): Promise<GuestFsReply> => {
    const reply = fsAwait(tag, onData);
    try {
      fsSend(tag, verb, args).catch((e: unknown) => fsPending.get(tag)?.reject(e instanceof Error ? e : new Error(String(e))));
    } catch (e) {
      fsPending.delete(tag);
      return Promise.reject(e);
    }
    return reply;
  };
  const fs: GuestFs = {
    call: (verb, args, onData) => fsCall(String(++fsTag), verb, args, onData),
    async write(path, mode, mkdirp, chunks) {
      const tag = String(++fsTag);
      const reply = fsAwait(tag);
      reply.catch(() => {});
      try {
        await fsSend(tag, "wbeg", [path, mode, mkdirp ? "1" : "0"]);
        let sent = 0;
        for await (const c of chunks) {
          for (let o = 0; o < c.length; o += FS_CHUNK) {
            await fsFrame("FSWD", tag, c.subarray(o, o + FS_CHUNK));
            // Ack every 16 MiB: a failed append (ENOSPC) aborts early instead of at wend.
            if ((sent += Math.min(FS_CHUNK, c.length - o)) >= 16 * 1024 * 1024) {
              sent = 0;
              const a = await fsCall(String(++fsTag), "wsync", [tag]);
              if (a.exit !== 0) throw new Error(`fs: write failed: ${utf8d.decode(a.body)}`);
            }
          }
        }
      } catch (e) {
        fsPending.delete(tag);
        fsSend(tag, "wabort", []).catch(() => {});
        throw e;
      }
      await fsSend(tag, "wend", []);
      return reply;
    },
    watch(path, listener) {
      const tag = String(++fsTag);
      fsWatch.set(tag, listener);
      const ready = fsCall(tag, "watch", [path]);
      ready.then((r) => r.exit === 0 || fsWatch.delete(tag), () => fsWatch.delete(tag));
      return {
        ready,
        stop: () => {
          if (!fsWatch.delete(tag)) return;
          fsCall(String(++fsTag), "unwatch", [tag]).catch(() => {});
        },
      };
    },
  };
  const endFs = (type: string, tag: string, payload: Uint8Array): void => {
    if (type === "FSEV") {
      const [letters = "", dir = "", name] = utf8d.decode(payload).split("\t");
      fsWatch.get(tag)?.(letters, name === undefined ? dir : `${dir === "/" ? "" : dir}/${name}`);
      return;
    }
    const p = fsPending.get(tag);
    if (!p) return;
    if (type === "FSRD") return p.onData?.(payload);
    fsPending.delete(tag);
    const nl = payload.indexOf(0x0a);
    const exit = Number(utf8d.decode(payload.subarray(0, nl < 0 ? payload.length : nl)));
    p.resolve({ exit: Number.isInteger(exit) ? exit : 2, body: nl < 0 ? new Uint8Array(0) : payload.subarray(nl + 1) });
  };
  const sendRpcr = (tag: string, exit: number, text: string): Promise<void> => driver.bulkWrite(1, rpcrFrame(tag, exit, text));
  const answerRpcq = async (tag: string, payload: Uint8Array, stamped: boolean): Promise<void> => {
    let p = 0;
    const field = (): string | null => {
      const z = payload.indexOf(0, p);
      if (z < 0) return null;
      const f = utf8d.decode(payload.subarray(p, z));
      p = z + 1;
      return f;
    };
    // RPCA: the root relay's run id first; the CLI's own INBASH_PROC field is ignored.
    const run = stamped ? field() : null;
    const procField = field();
    const proc = stamped ? run : procField;
    const argc = field();
    const argv: string[] = [];
    let ok =
      proc !== null && argc !== null && /^[0-9]{1,4}$/.test(argc) && (!stamped || (run !== null && /^[a-z0-9]{1,32}$/.test(run)));
    for (let k = 0; ok && k < Number(argc); k++) {
      const f = field();
      if (f === null) ok = false;
      else argv.push(f);
    }
    const mapped = ok ? rpcFromArgv(argv, payload.subarray(p)) : null;
    if (mapped === null) return sendRpcr(tag, 2, USAGE);
    let result: GuestRpcResult;
    try {
      const call: GuestRpcCall = stamped
        ? { n: Number(tag), from: run, run, rpc: mapped.rpc }
        : { n: Number(tag), from: proc === "" ? null : proc, rpc: mapped.rpc };
      result = rpcHandler ? await rpcHandler(call) : { ok: false, code: "no-handler", message: "no RPC handler registered" };
    } catch (e) {
      result = { ok: false, code: "host-error", message: e instanceof Error ? e.message : String(e) };
    }
    const { exit, text } = formatReply(result, mapped.format);
    return sendRpcr(tag, exit, text);
  };
  const endRpcq = (q: { tag: string; type: string; stamped: boolean; bytes: Uint8Array | null }): void => {
    if (q.bytes === null) return;
    if (q.type.startsWith("FS")) endFs(q.type, q.tag, q.bytes);
    else answerRpcq(q.tag, q.bytes, q.stamped).catch(() => {});
  };
  driver.onBulk((bytes) => {
    let i = 0;
    while (i < bytes.length) {
      if (q2) {
        const q = q2;
        const n = Math.min(q.len - q.got, bytes.length - i);
        q.bytes?.set(bytes.subarray(i, i + n), q.got);
        q.got += n;
        i += n;
        if (q.got === q.len) {
          q2 = null;
          endRpcq(q);
        }
        continue;
      }
      const n = Math.min(INB2_HEADER_BYTES - h2n, bytes.length - i);
      h2.set(bytes.subarray(i, i + n), h2n);
      h2n += n;
      i += n;
      if (h2n < INB2_HEADER_BYTES) continue;
      const m = INB2_RPC.exec(String.fromCharCode(...h2));
      if (m === null) {
        // Not a header: drop up to the next possible header start and keep scanning.
        noise++;
        const at = h2.indexOf(0x49, 1);
        if (at < 0) h2n = 0;
        else {
          h2.copyWithin(0, at);
          h2n = INB2_HEADER_BYTES - at;
        }
        continue;
      }
      h2n = 0;
      frames++;
      const type = m[1]!;
      const stamped = type === "RPCA";
      const tag = m[2]!.trim();
      const len = Number(m[3]!.trim());
      if (len > MAX_RPC_BYTES) {
        // Refuse before allocating; skip the payload. (FS frames are never this long: FS_CHUNK.)
        if (!type.startsWith("FS")) sendRpcr(tag, 1, `inbash: too-large: request of ${len} bytes exceeds ${MAX_RPC_BYTES}\n`).catch(() => {});
        q2 = { tag, type, stamped, bytes: null, got: 0, len };
      } else {
        q2 = { tag, type, stamped, bytes: new Uint8Array(len), got: 0, len };
        if (len === 0) {
          const q = q2;
          q2 = null;
          endRpcq(q);
        }
      }
    }
  }, 1);

  const handshake = (via: "cold" | "restored", timeoutMs = 60_000): Promise<Handshake> =>
    new Promise<Handshake>((resolve, reject) => {
      // A (re)connect starts on a frame boundary: drop any half-parsed bulk frame.
      resetBulk();
      const timer = setTimeout(() => {
        onReady = null;
        pongs.clear();
        reject(new Error(`handshake (${via}) timed out after ${timeoutMs} ms`));
      }, timeoutMs);
      if (via === "cold") {
        const done = (version: string): void => {
          clearTimeout(timer);
          onReady = null;
          resolve({ agentVersion: version, via, orphans: [] });
        };
        if (ready !== null) done(ready);
        else onReady = done;
        return;
      }
      const nonce = Math.random().toString(36).slice(2, 10);
      pongs.set(nonce, (ids, version) => {
        clearTimeout(timer);
        resolve({ agentVersion: version, via, orphans: ids });
      });
      send(`PING ${nonce} ${Math.floor(Date.now() / 1000)}`);
    });

  const spawn = (request: SpawnRequest): SpawnHandle => {
    const { id, command, trust = "app" } = request;
    if (!/^[a-z0-9]{1,32}$/.test(id)) throw new Error(`spawn: bad id ${JSON.stringify(id)}`);
    if (trust !== "app" && trust !== "agent") throw new Error(`spawn: bad trust ${JSON.stringify(trust)}`);
    if (procs.has(id)) throw new Error(`spawn: id ${id} already running`);
    const source = render(command);
    let resolvePid: (pid: number) => void = () => {};
    let resolveExit: (exit: GuestExit) => void = () => {};
    let rejectPid: (e: Error) => void = () => {};
    let rejectExit: (e: Error) => void = () => {};
    const pid = new Promise<number>((res, rej) => {
      resolvePid = res;
      rejectPid = rej;
    });
    const exit = new Promise<GuestExit>((res, rej) => {
      resolveExit = res;
      rejectExit = rej;
    });
    pid.catch(() => {});
    exit.catch(() => {});
    const proc: Proc = {
      id,
      resolvePid,
      resolveExit,
      fail: (e) => {
        rejectPid(e);
        rejectExit(e);
      },
      reap: () => {
        rejectPid(new Error(`inbash: ${id} reaped before its PID arrived`));
        resolveExit({ exitCode: null, signal: "KILL", reason: "reaped" });
      },
      listeners: new Set(),
      backlog: [],
    };
    procs.set(id, proc);
    const stdin = command.stdin !== undefined && command.stdin !== "" ? strToB64(command.stdin) : "-";
    send(`RUN ${id} ${strToB64(source)} ${stdin} ${trust}`);
    return {
      id,
      pid,
      exit,
      onOutput: (listener) => {
        proc.listeners.add(listener);
        if (proc.backlog) {
          const backlog = proc.backlog;
          proc.backlog = null;
          for (const [s, bytes, o] of backlog) listener(s, bytes, o);
        }
        return () => {
          proc.listeners.delete(listener);
        };
      },
    };
  };

  const put = async (path: string, data: Uint8Array | string, mode?: number): Promise<void> => {
    const bytes = typeof data === "string" ? utf8.encode(data) : data;
    const id = `put${++putSeq}`;
    const p64 = strToB64(path);
    const m = mode === undefined ? "" : ` ${mode.toString(8)}`;
    let offset = 0;
    do {
      const chunk = bytes.subarray(offset, offset + CHUNK_BYTES);
      offset += chunk.length;
      const last = offset >= bytes.length;
      const c64 = chunk.length === 0 ? "-" : bytesToB64(chunk);
      // One chunk in flight at a time keeps the guest tty input backlog bounded.
      await expectAck(id, `PUT ${id} ${p64} ${c64} ${last ? `1${m}` : "0"}`);
    } while (offset < bytes.length);
  };

  return {
    handshake,
    spawn,
    signal: (id, signal) => expectAck(id, `SIG ${id} ${signal}`),
    reap: () => expectAck("reap", "REAP"),
    put,
    onRpc: (handler) => {
      rpcHandler = handler;
      return () => {
        if (rpcHandler === handler) rpcHandler = null;
      };
    },
    stats: () => ({ frames, noise, running: procs.size }),
    fs,
  };
}
