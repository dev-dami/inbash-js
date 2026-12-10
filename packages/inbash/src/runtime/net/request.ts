/**
 * RequestController: Controller<"request"> and a thenable of NetResponse.
 *
 *   start   dispatch: the net.fetch envelope goes through the funnel; its
 *           handler runs the gateway pipeline (policy, cache, dedup, fetch).
 *   pause   hold: queued -> not sent; streaming -> the flight stops pulling
 *           the body once every waiter on it is held. A response that lands
 *           while held is delivered on resume.
 *   resume  release.
 *   cancel  abort: leave the flight; the flight aborts its fetch only when
 *           its last waiter leaves.
 *
 * The controller holds no network logic; the gateway drives it through
 * `patch`, `succeed` and `fail`.
 */
import { ControllerMachine } from "../../core/machine.ts";
import { isTerminal, serializeError } from "../../core/controller.ts";
import type { Caps, ControllerId, RequestDetail, Verb } from "../../core/controller.ts";
import type { OpEnvelope, RequestSpec } from "../../core/ops.ts";
import type { PendingEvent, StateWriter } from "../../core/state.ts";
import { NetError } from "../network.ts";
import type { NetResponse, NetResponseData, Request } from "../network.ts";

export const REQUEST_CAPS: Caps<"request"> = { start: "dispatch", pause: "hold", resume: "release", cancel: "abort" };

/** What the controller needs from the gateway. */
export interface RequestHooks {
  /** Send the envelope through the funnel (start, when the gateway did not dispatch it already). */
  readonly dispatch: (env: OpEnvelope) => Promise<unknown>;
  /** Hold state changed: the flight re-checks whether to pull. */
  readonly wake: (req: RequestController) => void;
  /** The request was cancelled: detach it from its flight. */
  readonly leave: (req: RequestController) => void;
}

export interface RequestInit {
  readonly envelope: OpEnvelope;
  readonly spec: RequestSpec;
  readonly origin: "host" | "guest";
  readonly parent: ControllerId | null;
  /** True when the gateway's op handler created it: `start` must not dispatch again. */
  readonly dispatched: boolean;
}

export function toResponse(data: NetResponseData, raw?: Uint8Array): NetResponse {
  const bytes = raw ?? new TextEncoder().encode(data.body);
  return Object.freeze({
    ...data,
    bytes: (): Uint8Array => bytes.slice(),
    ok: data.status >= 200 && data.status < 300,
    json: <T = unknown>(): T => JSON.parse(data.body) as T,
    text: (): string => data.body,
  });
}

export class RequestController extends ControllerMachine<"request"> implements Request {
  readonly spec: RequestSpec;
  readonly envelope: OpEnvelope;
  readonly origin: "host" | "guest";
  readonly #hooks: RequestHooks;
  readonly #done: Promise<NetResponse>;
  #resolve!: (value: NetResponse) => void;
  #reject!: (error: NetError) => void;
  #dispatched: boolean;
  #held = false;
  #closed = false;
  #released: (() => void)[] = [];
  #deferred: (() => void) | null = null;

  constructor(state: StateWriter, hooks: RequestHooks, init: RequestInit) {
    const method = init.spec.method ?? "GET";
    const detail: RequestDetail = { method, url: init.spec.url, origin: init.origin, phase: "queued", httpStatus: null, bytes: 0, cache: null, blockedBy: null };
    super(state, { id: `request:${init.envelope.id}`, kind: "request", caps: REQUEST_CAPS, parent: init.parent, label: `${method} ${init.spec.url}`, detail });
    this.spec = init.spec;
    this.envelope = init.envelope;
    this.origin = init.origin;
    this.#hooks = hooks;
    this.#dispatched = init.dispatched;
    this.#done = new Promise<NetResponse>((resolve, reject) => {
      this.#resolve = resolve;
      this.#reject = reject;
    });
    this.#done.catch(() => {});
  }

  then<A = NetResponse, B = never>(
    onfulfilled?: ((value: NetResponse) => A | PromiseLike<A>) | null,
    onrejected?: ((reason: unknown) => B | PromiseLike<B>) | null,
  ): Promise<A | B> {
    return this.#done.then(onfulfilled, onrejected);
  }

  /** Held by pause and not yet released. */
  get held(): boolean {
    return this.#held;
  }

  /** Cancelled (possibly not yet committed) or terminal: no more work for it. */
  get closed(): boolean {
    return this.#closed || isTerminal(this.inspect().status);
  }

  /** Resolves once the request is not held (or is closed). */
  released(): Promise<void> {
    if (!this.#held || this.closed) return Promise.resolve();
    return new Promise((resolve) => this.#released.push(resolve));
  }

  /** Detail change with the events that explain it. */
  patch(detail: Partial<RequestDetail>, events: readonly PendingEvent[]): void {
    if (this.closed) return;
    this.update({ detail: { ...this.inspect().detail, ...detail } }, events);
  }

  succeed(data: NetResponseData, detail: Partial<RequestDetail>, raw?: Uint8Array): void {
    if (this.closed) return;
    const deliver = (): void => {
      if (this.closed) return;
      const final = { ...this.inspect().detail, phase: "done" as const, httpStatus: data.status, cache: data.cache, ...detail };
      this.finish("succeeded", null, { detail: final }, [{ type: "request.response", data: { httpStatus: data.status, cache: data.cache, bytes: final.bytes } }]);
      this.#resolve(toResponse(data, raw));
    };
    if (this.#held) this.#deferred = deliver;
    else deliver();
  }

  fail(error: NetError, detail: Partial<RequestDetail> = {}, events: readonly PendingEvent[] = []): void {
    if (this.closed) return;
    this.finish("failed", serializeError(error), { detail: { ...this.inspect().detail, ...detail } }, events);
    this.#reject(error);
    this.#release();
  }

  protected async effect(verb: Verb, _reason: string | null, _signal: AbortSignal): Promise<void> {
    switch (verb) {
      case "start":
        if (this.#dispatched) return;
        this.#dispatched = true;
        try {
          await this.#hooks.dispatch(this.envelope);
        } catch (error) {
          this.fail(new NetError("network", `net.fetch was rejected: ${serializeError(error).message}`));
        }
        return;
      case "pause":
        this.#held = true;
        this.#hooks.wake(this);
        return;
      case "resume": {
        this.#held = false;
        const deferred = this.#deferred;
        this.#deferred = null;
        deferred?.();
        this.#release();
        this.#hooks.wake(this);
        return;
      }
      case "cancel":
        this.#closed = true;
        this.#held = false;
        this.#deferred = null;
        this.#reject(new NetError("aborted", `${this.id} was cancelled`));
        this.#release();
        this.#hooks.leave(this);
        return;
    }
  }

  #release(): void {
    const waiting = this.#released;
    this.#released = [];
    for (const resolve of waiting) resolve();
  }
}
