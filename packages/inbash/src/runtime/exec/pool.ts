/**
 * The host's view of the guest's agent-trust uid pool (ARCHITECTURE.md §11): `size`
 * pool users, of which `live` are held by runs that have not ended on the host. An
 * agent exec takes a slot before it spawns and gives it back when it settles; when
 * none is free it waits in a FIFO queue. Waiters leave by cancel/abort, by deadline
 * (`PoolWaitError("timeout")`, surfaced as code `pool_exhausted`), or by getting a slot.
 *
 * `quarantined` is the guest's last report (the count in its "no free user
 * (quarantined N)" answer); it only changes `free` for display and never blocks a
 * spawn: the guest re-sweeps its quarantined uids whenever it has none free, so the
 * host keeps trying instead of trusting a stale number.
 *
 * App trust (root) never touches the pool.
 */
import type { PoolInfo } from "../../core/controller.ts";

export const DEFAULT_POOL_SIZE = 16;
export const DEFAULT_QUEUE_TIMEOUT_MS = 60_000;

/** The guest's answer when every pool uid is taken or quarantined. */
const NO_FREE_USER = /no free user \(quarantined (\d+)\)/;

/** The quarantined count in a guest "no free user" error, else null. */
export function quarantinedOf(error: unknown): number | null {
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  const match = NO_FREE_USER.exec(message);
  return match === null ? null : Number(match[1]);
}

export class PoolWaitError extends Error {
  readonly kind: "timeout" | "aborted";
  constructor(kind: "timeout" | "aborted", message: string) {
    super(message);
    this.name = "PoolWaitError";
    this.kind = kind;
  }
}

/** A held pool uid. `release` is idempotent. */
export interface Slot {
  readonly release: () => void;
}

export interface EnterOptions {
  readonly signal?: AbortSignal;
  /** Give up after this many ms in the queue (an immediate slot never times out). */
  readonly timeoutMs: number;
  /** Join at the head of the queue (a run whose spawn the guest bounced). */
  readonly head?: boolean;
}

export interface Ticket {
  /** Set when the pool was full: where the waiter stands right now. */
  readonly queued: { readonly position: number; readonly depth: number } | null;
  /** Resolves with the slot; rejects PoolWaitError (timeout) or the signal's reason (abort). */
  readonly slot: Promise<Slot>;
}

interface Waiter {
  readonly grant: (slot: Slot) => void;
  readonly fail: (error: unknown) => void;
}

export class UidPool {
  #size: number;
  #live = 0;
  #quarantined = 0;
  readonly #queue: Waiter[] = [];
  readonly #listeners = new Set<(info: PoolInfo) => void>();

  constructor(size: number = DEFAULT_POOL_SIZE) {
    this.#size = validSize(size);
  }

  info(): PoolInfo {
    return { size: this.#size, free: Math.max(0, this.#size - this.#live - this.#quarantined), quarantined: this.#quarantined };
  }

  live(): number {
    return this.#live;
  }

  queued(): number {
    return this.#queue.length;
  }

  /** Called when the size or the quarantined count changes (not on every slot). */
  onChange(listener: (info: PoolInfo) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  setSize(size: number): PoolInfo {
    this.#size = validSize(size);
    this.#drain();
    return this.#changed();
  }

  /** The guest's quarantined count (from its ERR text). */
  setQuarantined(count: number): void {
    if (count === this.#quarantined) return;
    this.#quarantined = count;
    this.#changed();
  }

  /** The guest was reaped or replaced: its quarantine is gone or unknown. */
  clearQuarantine(): void {
    this.setQuarantined(0);
  }

  enter(options: EnterOptions): Ticket {
    const { signal, timeoutMs, head = false } = options;
    if (signal?.aborted) return { queued: null, slot: Promise.reject(signal.reason) };
    if (this.#live < this.#size) return { queued: null, slot: Promise.resolve(this.#take()) };
    let waiter!: Waiter;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    const cleanup = (): void => {
      clearTimeout(timer);
      if (onAbort !== undefined) signal?.removeEventListener("abort", onAbort);
      const at = this.#queue.indexOf(waiter);
      if (at >= 0) this.#queue.splice(at, 1);
    };
    const slot = new Promise<Slot>((resolve, reject) => {
      waiter = {
        grant: (s) => {
          cleanup();
          resolve(s);
        },
        fail: (error) => {
          cleanup();
          reject(error);
        },
      };
      timer = setTimeout(() => waiter.fail(new PoolWaitError("timeout", `no free pool user within ${timeoutMs}ms`)), timeoutMs);
      if (signal !== undefined) {
        onAbort = () => waiter.fail(signal.reason);
        signal.addEventListener("abort", onAbort, { once: true });
      }
    });
    if (head) this.#queue.unshift(waiter);
    else this.#queue.push(waiter);
    return { queued: { position: this.#queue.indexOf(waiter) + 1, depth: this.#queue.length }, slot };
  }

  #take(): Slot {
    this.#live++;
    let held = true;
    return {
      release: () => {
        if (!held) return;
        held = false;
        this.#live--;
        this.#drain();
      },
    };
  }

  #drain(): void {
    while (this.#live < this.#size && this.#queue.length > 0) this.#queue[0]!.grant(this.#take());
  }

  #changed(): PoolInfo {
    const info = this.info();
    for (const listener of [...this.#listeners]) listener(info);
    return info;
  }
}

function validSize(size: number): number {
  if (!Number.isInteger(size) || size < 1) throw new RangeError(`pool size must be a positive integer, got ${size}`);
  return size;
}
