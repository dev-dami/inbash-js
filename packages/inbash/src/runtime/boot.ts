/**
 * boot: one Runtime per origin+scope. The machine is a Controller<"machine">
 * (boot / halt-cpu / run-cpu / shutdown), so boot progress is observable like
 * any other piece.
 *
 *   const runtime = await Inbash.boot({ storage: "persistent", memory: 128 * 1024 * 1024 });
 *
 * Multi-tab: the first tab to win the Web Lock `inbash:<scope>:leader` owns the
 * VM, the SQLite worker and the cron scheduler. Other tabs are followers: same
 * Runtime API, every call is posted as an OpEnvelope over BroadcastChannel
 * `inbash:<scope>`, and the leader's event stream is relayed back in seq order.
 * When the leader tab closes, a follower wins the lock and boots (snapshot
 * restore, ~330 ms + SQLite open), then runs cron recovery. In-flight follower
 * controllers fail with ControllerError("leader-lost").
 */
import type { CommandInput } from "../core/command.ts";
import type { Controller } from "../core/controller.ts";
import type { EventStream } from "../core/events.ts";
import type { Op, OpResult } from "../core/ops.ts";
import type { RuntimeState } from "../core/state.ts";
import type { Guest } from "../kernel/guest.ts";
import type { GuestNetwork, KernelDriverFactory } from "../kernel/driver.ts";
import type { ImageSource } from "../rootfs/image.ts";
import type { SnapshotMode } from "../rootfs/snapshot.ts";
import type { CronController } from "./cron.ts";
import type { NetController, NetPolicy } from "./network.ts";
import type { ExecController, ExecOptions, Process } from "./process.ts";
import type { StoreController } from "./storage.ts";

export interface BootOptions {
  /**
   * "persistent": SQLite on OPFS + session snapshots (guest filesystem survives reloads).
   * "memory": nothing outlives the tab. Node is always "memory" in v1.
   * Default "persistent" in browsers.
   */
  readonly storage?: "persistent" | "memory";
  /** Guest RAM in bytes. Default 128 MiB. Must exceed 64 MiB + initrd (~75 MiB minimum for the default image). */
  readonly memory?: number;
  /** Default: the pinned release manifest for this package version. */
  readonly image?: ImageSource;
  /** Default "session" when storage is persistent, else "golden". */
  readonly snapshot?: SnapshotMode;
  readonly net?: NetPolicy & { readonly guestNetwork?: GuestNetwork };
  /** Isolates OPFS directory, lock and channel names. Default "default". */
  readonly scope?: string;
  /** "leader": Web Locks election (default in browsers). "solo": no election (Node, tests). */
  readonly tabs?: "leader" | "solo";
  /** What a hidden tab does. "run" (default) keeps cron going, throttled by the browser. "halt" stops the CPU. */
  readonly whenHidden?: "run" | "halt";
  readonly events?: { readonly retain?: number; readonly persist?: number };
  /** Inject a driver (default v86Driver()) or a whole Guest (tests: TestGuest). */
  readonly kernel?: KernelDriverFactory | { readonly guest: Guest };
  readonly signal?: AbortSignal;
}

export interface Runtime {
  readonly role: "leader" | "follower";
  /** The boot controller. */
  readonly machine: Controller<"machine">;
  readonly state: RuntimeState;
  readonly events: EventStream;

  /** Shorthand for `runtime.process.exec`. */
  readonly exec: (command: CommandInput, options?: ExecOptions) => Process;
  readonly process: ExecController;
  readonly cron: CronController;
  readonly store: StoreController;
  readonly net: NetController;

  /** The funnel every method above goes through. */
  readonly dispatch: (op: Op) => Promise<OpResult>;
  /** Ask for persistent storage (navigator.storage.persist) and report quota. */
  readonly persist: () => Promise<{ readonly persisted: boolean; readonly usage: number; readonly quota: number }>;
  /** machine.cancel() plus closing SQLite and channels. */
  readonly shutdown: () => Promise<void>;
}

/** Create without booting: the machine controller is `idle`; call `runtime.machine.start()`. */
export function create(options?: BootOptions): Runtime {
  void options;
  throw new Error("not implemented");
}

/** create() + machine.start(); resolves when the guest agent has answered. */
export function boot(options?: BootOptions): Promise<Runtime> {
  void options;
  throw new Error("not implemented");
}
