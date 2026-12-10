/**
 * The public shape of boot(): BootOptions in, Runtime out. boot.ts re-exports both,
 * so the `inbash` root types are unchanged.
 *
 * Multi-tab (`role`): the first tab to win the Web Lock `inbash:<scope>:leader` owns
 * the VM, the SQLite worker and the cron scheduler. Other tabs are followers: same
 * Runtime API, every call is posted as an OpEnvelope over BroadcastChannel
 * `inbash:<scope>`, and the leader's event stream is relayed back in seq order.
 * When the leader tab closes, a follower wins the lock and boots (snapshot
 * restore, ~330 ms + SQLite open), then runs cron recovery. In-flight follower
 * controllers fail with ControllerError("leader-lost").
 */
import type { Controller } from "../../core/controller.ts";
import type { EventStream } from "../../core/events.ts";
import type { Op, OpResult } from "../../core/ops.ts";
import type { RuntimeState } from "../../core/state.ts";
import type { GuestNetwork } from "../../kernel/driver.ts";
import type { KernelSource } from "./kernel.ts";
import type { ImageSource } from "../../rootfs/image.ts";
import type { SnapshotMode } from "../../rootfs/snapshot.ts";
import type { Db } from "../db/index.ts";
import type { CronController } from "../cron.ts";
import type { NetController, NetPolicy } from "../network.ts";
import type { FsApi } from "../fs.ts";
import type { ExecController } from "../process.ts";
import type { StoreController } from "../storage.ts";

export interface BootOptions {
  /**
   * "persistent": SQLite on OPFS + session snapshots (guest filesystem survives reloads).
   * "memory": nothing outlives the tab. Node is always "memory" in v1.
   * Default "persistent" in browsers.
   */
  readonly storage?: "persistent" | "memory";
  /**
   * Browsers: URL of sqlite-wasm's `sqlite3.wasm` (`@sqlite.org/sqlite-wasm/sqlite3.wasm`).
   * Default: `sqlite3.wasm` next to `db.worker.js` (shipped in dist/; Vite, webpack and
   * Turbopack emit it as an asset). Pass it when the app serves the file elsewhere.
   * Relative URLs resolve against the page. Ignored in Node.
   */
  readonly sqliteWasmUrl?: string;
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
  readonly events?: { readonly retain?: number; readonly persist?: number };
  /**
   * The kernel: a KernelAdapter factory (default `() => v86Adapter()`), called once per
   * boot attempt so a failed snapshot restore can fall back to a fresh machine; its
   * capabilities drive the runtime. Also accepted: one adapter instance (boots once),
   * a legacy KernelDriverFactory, or a whole Guest (tests: TestGuest).
   */
  readonly kernel?: KernelSource;
  readonly signal?: AbortSignal;
  /**
   * Per-run rate limit on guest CLI calls from agent-trust processes (ARCHITECTURE.md §11).
   * Default 20 calls/s with a burst of 40; a process's `grants.rate` overrides `perSecond`.
   * `globalPerSecond` / `globalBurst` set the ceiling shared by all agent runs (default 200/s, burst 400).
   */
  readonly guestRpcRate?: {
    readonly perSecond?: number;
    readonly burst?: number;
    readonly globalPerSecond?: number;
    readonly globalBurst?: number;
  };
  /** @internal Use this Db instead of opening one (Node tests: two boots share one Db). The runtime never closes it. */
  readonly db?: Db;
}

export interface Runtime {
  readonly role: "leader" | "follower";
  /** The boot controller. */
  readonly machine: Controller<"machine">;
  readonly state: RuntimeState;
  readonly events: EventStream;

  /** Call it to run a command (`runtime.exec("ls")`); `.get/.list/.observe` see every Process. */
  readonly exec: ExecController;
  readonly cron: CronController;
  readonly store: StoreController;
  readonly net: NetController;
  /** File operations for trusted host code (ARCHITECTURE.md §12). Follower tabs: not available. */
  readonly fs: FsApi;

  /** The funnel every method above goes through. */
  readonly dispatch: (op: Op) => Promise<OpResult>;
  /** Ask for persistent storage (navigator.storage.persist) and report quota. */
  readonly persist: () => Promise<{ readonly persisted: boolean; readonly usage: number; readonly quota: number }>;
  /** machine.cancel() plus closing SQLite and channels. */
  readonly shutdown: () => Promise<void>;
}
