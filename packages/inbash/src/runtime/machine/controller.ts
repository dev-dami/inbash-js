/**
 * The machine controller (`machine:main`): boot / halt-cpu / run-cpu / shutdown.
 * It is the dispatch source, so it is built before every other piece.
 *
 *   start:  prepare (open storage) -> fetching-image -> booting -> ready, then
 *           gate.open(), exec.machineUp(), cron.open().
 *   pause:  adapter.halt(), gate.close() (spawns queue until resume).
 *   resume: adapter.run(), gate.open(), cron.wake().
 *   cancel: cron.close(), save the session snapshot, cancel live processes (they
 *           have no parent, so the cascade does not reach them), exec.machineDown(),
 *           adapter.destroy().
 *
 * The machine runs on a KernelAdapter (kernel/adapter.ts) and its capabilities drive
 * behaviour: the guest is wrapped by `gateGuest(caps)`, boot goes through
 * `bootSession`, and with caps.snapshots false no snapshot is keyed, restored or saved.
 *
 * Snapshots (rootfs/snapshot.ts), unless mode "off": start keys them by image +
 * adapter name + memory + network mode and restores the best one (session, else
 * golden): bootSession({ state }) (adapter handshakes "restored" within 5 s) -> REAP ->
 * cron.open({ restored }). REAP is skipped when the snapshot index says no process
 * was live and the agent's PONG lists none. A snapshot that fails is rejected and the next is
 * tried on a fresh adapter; cold boot is last. After a cold boot the golden
 * state is taken before the gate opens and written in idle time. Mode
 * "session" also saves 30 s after the last process event if none is live, when
 * the page is hidden (live processes possible; recorded in the index), and on
 * shutdown after processes are cancelled (into the inactive A/B slot).
 *
 * @internal
 */
import { ControllerMachine } from "../../core/machine.ts";
import { isTerminal, serializeError } from "../../core/controller.ts";
import type { Caps, MachineDetail, MachinePhase, PoolInfo, Verb } from "../../core/controller.ts";
import type { StateWriter } from "../../core/state.ts";
import { bootSession, gateGuest, type Capabilities, type KernelAdapter } from "../../kernel/adapter.ts";
import type { GuestNetwork } from "../../kernel/driver.ts";
import type { Guest } from "../../kernel/guest.ts";
import type { ImageManifest, ResolvedImage } from "../../rootfs/image.ts";
import type { SnapshotKeyParts, SnapshotMode, SnapshotStore } from "../../rootfs/snapshot.ts";
import type { CronRuntime } from "../cron/controller.ts";
import type { ExecRuntime } from "../exec/index.ts";
import { PID_WAIT_MS, type GuestGate } from "./gate.ts";

const MACHINE_CAPS: Caps<"machine"> = { start: "boot", pause: "halt-cpu", resume: "run-cpu", cancel: "shutdown" };
/** How long shutdown waits for a live process to honour TERM/KILL before settling it machine-down. */
const PROCESS_CANCEL_MS = PID_WAIT_MS + 2_000;
/** Session saves this long after the last process event. */
const SESSION_IDLE_MS = 30_000;

export interface MachineSnapshots {
  readonly store: SnapshotStore;
  readonly mode: SnapshotMode;
  /** Default 30 s. */
  readonly idleMs?: number;
}

const keyParts = (m: ImageManifest, driver: string, memoryBytes: number, network: GuestNetwork["mode"]): SnapshotKeyParts => ({
  driver,
  imageId: m.id,
  kernelSha256: m.kernel.sha256,
  initrdSha256: m.initrd.sha256,
  biosSha256: `${m.bios.seabios.sha256}:${m.bios.vgabios.sha256}`,
  agentVersion: m.agentVersion,
  memoryBytes,
  network,
});

const reasonOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

const idle = (work: () => void): void => {
  const ric = (globalThis as { requestIdleCallback?: (cb: () => void, o?: { timeout: number }) => number }).requestIdleCallback;
  if (typeof ric === "function") ric(work, { timeout: 10_000 });
  else setTimeout(work, 0);
};

export interface MachineDeps {
  readonly state: StateWriter;
  readonly memoryBytes: number;
  readonly role: "leader" | "follower";
  readonly network: GuestNetwork;
  readonly gate: GuestGate;
  /** A fresh KernelAdapter per boot attempt, or a ready Guest (tests). */
  readonly kernel: { readonly adapter: () => Promise<KernelAdapter> } | { readonly guest: Guest };
  /** Resolve the image; only called with an adapter. */
  readonly image: (signal: AbortSignal) => Promise<ResolvedImage>;
  /** Runs first on start: wait for a previous runtime's shutdown, open storage. */
  readonly prepare?: () => Promise<void>;
  readonly exec: Pick<ExecRuntime, "machineUp" | "machineDown" | "setPool" | "pool" | "onPool">;
  readonly cron: Pick<CronRuntime, "open" | "wake" | "close">;
  readonly handshakeMs?: number;
  /** Restore handshake budget (ms); default 20 s. */
  readonly restoreHandshakeMs?: number;
  /** Absent: always cold boot. */
  readonly snapshots?: MachineSnapshots;
  readonly onError: (error: unknown) => void;
}

export class MachineController extends ControllerMachine<"machine"> {
  readonly #deps: MachineDeps;
  #adapter: KernelAdapter | null = null;
  #halted = false;
  /** Snapshot key of the running machine (null: snapshots off or not up yet). */
  #key: string | null = null;
  /** Snapshot writes, one at a time; shutdown waits for them. */
  #saving: Promise<void> = Promise.resolve();
  /** The in-flight session save, the state capture included; shutdown waits for it. */
  #sessionP: Promise<void> = Promise.resolve();
  #sessionInFlight = false;
  #stopSession: (() => void) | null = null;
  #offPool: (() => void) | null = null;

  constructor(deps: MachineDeps) {
    const detail: MachineDetail = {
      phase: "down",
      memoryBytes: deps.memoryBytes,
      image: { id: "", bytesFetched: 0, bytesTotal: null },
      bootMs: null,
      restoreMs: null,
      role: deps.role,
    };
    super(deps.state, { id: "machine:main", kind: "machine", caps: MACHINE_CAPS, label: "main", detail });
    this.#deps = deps;
  }

  /** Record the agent-trust uid pool in `detail.pool` with a machine.pool event. */
  #pool(info: PoolInfo): void {
    const prev = this.inspect().detail.pool;
    if (prev !== undefined && prev.size === info.size && prev.free === info.free && prev.quarantined === info.quarantined) return;
    this.update({ detail: { ...this.inspect().detail, pool: info } }, [{ type: "machine.pool", data: info }]);
  }

  #phase(phase: MachinePhase, patch: Partial<MachineDetail> = {}, note: string | null = null): void {
    this.update({ detail: { ...this.inspect().detail, ...patch, phase } }, [{ type: "machine.phase", data: { phase, detail: note } }]);
  }

  protected async effect(verb: Verb, _reason: string | null, signal: AbortSignal): Promise<void> {
    if (verb === "start") return this.#start(signal);
    if (verb === "pause") {
      await this.#adapter?.halt();
      this.#halted = true;
      this.#deps.gate.close();
      this.#phase("halted");
      return;
    }
    if (verb === "resume") {
      await this.#adapter?.run();
      this.#halted = false;
      this.#deps.gate.open();
      this.#deps.cron.wake();
      this.#phase("ready");
      return;
    }
    return this.#shutdown();
  }

  async #start(signal: AbortSignal): Promise<void> {
    const deps = this.#deps;
    const t0 = performance.now();
    try {
      await deps.prepare?.();
      signal.throwIfAborted();
      let restored = false;
      let retriedOk = false;
      // Recorded only if the boot ends up on a lower candidate or cold; a retry that works leaves it null.
      let fallback: MachineDetail["restoreFallback"] = null;
      if ("guest" in deps.kernel) {
        deps.gate.attach(deps.kernel.guest);
        this.#phase("booting", { image: { id: "injected", bytesFetched: 0, bytesTotal: null } });
        await deps.kernel.guest.handshake("cold", deps.handshakeMs);
      } else {
        this.#phase("fetching-image");
        const image = await deps.image(signal);
        const bytes = image.manifest.kernel.bytes + image.manifest.initrd.bytes;
        signal.throwIfAborted();
        // Images before the configurable pool had 16 pool users baked in.
        this.#pool(deps.exec.setPool(image.manifest.uidPool ?? 16));
        const imageDetail = { id: image.manifest.id, bytesFetched: bytes, bytesTotal: bytes };
        let adapter = await this.#newAdapter();
        // A kernel without snapshots never keys, restores or saves one.
        const snaps = deps.snapshots !== undefined && deps.snapshots.mode !== "off" && adapter.caps.snapshots ? deps.snapshots : null;
        const boot = { image, memoryBytes: deps.memoryBytes, network: deps.network, signal };
        if (snaps !== null) {
          const key = await snaps.store.key(keyParts(image.manifest, adapter.name, deps.memoryBytes, deps.network.mode));
          this.#key = key;
          let retried: string | null = null;
          const skip: string[] = [];
          for (;;) {
            const best = await snaps.store.loadBest(key, snaps.mode, skip).catch((error: unknown) => {
              deps.onError(error);
              fallback = { candidate: snaps.mode === "session" ? "session" : "golden", reason: `load failed: ${reasonOf(error)}` };
              this.#phase("restoring", { image: imageDetail }, "snapshot load failed; cold boot");
              return null;
            });
            signal.throwIfAborted();
            if (best === null) break;
            this.#phase("restoring", { image: imageDetail }, `${best.info.kind} snapshot`);
            try {
              const { orphans } = await this.#boot(adapter, { ...boot, state: best.state });
              signal.throwIfAborted();
              const guest = this.#guest!;
              // Restore never resurrects processes: kill what the snapshot was running.
              // A clean snapshot (no live process at save, none in PONG) needs no REAP.
              if (best.info.live !== false || orphans.length > 0) await guest.reap();
              restored = true;
              retriedOk = retried === best.info.file;
              break;
            } catch (error) {
              if (signal.aborted) throw error;
              const reason = `restore failed: ${reasonOf(error)}`;
              // A handshake timeout says the box was slow, not that the blob is bad: keep it, skip it, try
              // the next candidate. Anything else gets one retry on the same blob, then the blob is rejected.
              const timedOut = /timed out/.test(reasonOf(error));
              if (!timedOut && retried !== best.info.file) {
                retried = best.info.file;
                deps.onError(new Error(`inbash: ${best.info.kind} snapshot failed to restore (${reasonOf(error)}); retrying once`));
                this.#phase("restoring", { image: imageDetail }, `${best.info.kind} snapshot ${reason}; retrying once`);
                await this.#teardown();
                adapter = await this.#newAdapter();
                continue;
              }
              deps.onError(new Error(`inbash: ${best.info.kind} snapshot failed to restore (${reasonOf(error)}); trying the next`));
              fallback = { candidate: best.info.kind, reason: timedOut ? `${reason} (kept)` : reason };
              this.#phase("restoring", { image: imageDetail }, `${best.info.kind} snapshot ${reason}; trying the next`);
              if (timedOut) skip.push(best.info.file);
              else await snaps.store.reject(best.info).catch(deps.onError);
              await this.#teardown();
              adapter = await this.#newAdapter();
            }
          }
        }
        if (!restored) {
          this.#phase("booting", { image: imageDetail });
          await this.#boot(adapter, boot);
          signal.throwIfAborted();
          // The golden state: taken before anything runs, written when the page is idle.
          if (snaps !== null) {
            const state = await adapter.save().catch((error: unknown) => (this.#saveFailed("golden", error), null));
            if (state !== null) idle(() => void this.#save("golden", state, false));
          }
        }
      }
      signal.throwIfAborted();
      const ms = Math.round(performance.now() - t0);
      this.#phase("ready", { bootMs: ms, restoreMs: restored ? ms : null, ...(fallback === null ? {} : { restoreFallback: fallback }), ...(retriedOk ? { restoreRetried: true } : {}) }, restored ? "restored" : null);
      if (deps.snapshots?.mode === "session" && this.#key !== null) this.#watchSession(deps.snapshots);
      deps.gate.open();
      deps.exec.machineUp();
      this.#offPool?.();
      this.#offPool = deps.exec.onPool((info) => this.#pool(info));
      this.#pool(deps.exec.pool());
      await deps.cron.open(restored ? { restored: true } : undefined);
    } catch (error) {
      if (signal.aborted) throw error;
      // Leave nothing half-up: the start rejects and the machine is failed.
      await this.#teardown();
      this.finish("failed", serializeError(error), { detail: { ...this.inspect().detail, phase: "down" } }, [
        { type: "machine.phase", data: { phase: "down", detail: error instanceof Error ? error.message : String(error) } },
      ]);
      throw error;
    }
  }

  /** The guest of the running adapter (gated by its caps). */
  #guest: Guest | null = null;

  /** Caps of the running adapter; null before boot or with an injected guest. */
  kernelCaps(): Capabilities | null {
    return this.#adapter?.caps ?? null;
  }

  async #newAdapter(): Promise<KernelAdapter> {
    const kernel = this.#deps.kernel as { readonly adapter: () => Promise<KernelAdapter> };
    const adapter = await kernel.adapter();
    this.#adapter = adapter;
    this.#guest = null;
    this.onAdapter(adapter);
    return adapter;
  }

  /** Hook for the assembly (crash watch). Called once per adapter, before it boots. */
  protected onAdapter(_adapter: KernelAdapter): void {}

  /** bootSession, then hand the caps-gated guest to the gate. */
  async #boot(adapter: KernelAdapter, options: Parameters<typeof bootSession>[1]): Promise<{ readonly orphans: readonly string[] }> {
    const session = await bootSession(adapter, options);
    const guest = gateGuest(session.guest, adapter.caps);
    this.#guest = guest;
    this.#deps.gate.attach(guest);
    return session.handshake;
  }

  /** Write a snapshot after the ones already queued. Never rejects. */
  #save(kind: "golden" | "session", state: ArrayBuffer, live: boolean): Promise<void> {
    const { snapshots } = this.#deps;
    const key = this.#key;
    if (snapshots === undefined || key === null) return Promise.resolve();
    this.#saving = this.#saving.then(async () => {
      await snapshots.store.save(kind, key, state, this.#deps.state.events.seq(), live);
      if (kind === "golden") await snapshots.store.prune(key);
    }).catch((error: unknown) => this.#saveFailed(kind, error));
    return this.#saving;
  }

  /** A snapshot capture or write failed: report it, and make it visible in the detail and as a machine.phase event. */
  #saveFailed(kind: "golden" | "session", error: unknown): void {
    this.#deps.onError(error);
    try {
      this.#phase(this.inspect().detail.phase, { saveError: { kind, reason: reasonOf(error) } }, `${kind} snapshot save failed: ${reasonOf(error)}`);
    } catch {
      // The machine is already gone; onError has it.
    }
  }

  /** Guest processes this runtime still tracks as running. */
  #liveProcesses(): number {
    return this.#deps.state.list("process").filter((p) => !isTerminal(p.inspect().status)).length;
  }

  /**
   * Session snapshot of the running machine; concurrent requests share one save.
   * `idleOnly`: skip it while any process is live (the idle save is a clean snapshot).
   *
   * `#sessionP` covers the whole save, `adapter.save()` included: shutdown awaits it, so
   * a save that is already capturing state cannot write a stale `live=true` snapshot
   * after shutdown has returned.
   */
  async saveSession(idleOnly = false): Promise<void> {
    const adapter = this.#adapter;
    if (this.#deps.snapshots?.mode !== "session" || this.#key === null || adapter === null || !adapter.caps.snapshots) return this.#sessionP;
    if (this.#sessionInFlight) return this.#sessionP;
    const live = this.#liveProcesses() > 0;
    if (idleOnly && live) return this.#sessionP;
    this.#sessionInFlight = true;
    this.#sessionP = this.#runSession(adapter, live).finally(() => {
      this.#sessionInFlight = false;
    });
    return this.#sessionP;
  }

  async #runSession(adapter: KernelAdapter, live: boolean): Promise<void> {
    try {
      const state = await adapter.save();
      await this.#save("session", state, live);
    } catch (error) {
      this.#saveFailed("session", error);
    }
  }

  /** Session saves: `idleMs` after the last process event, and when the page is hidden. */
  #watchSession(snaps: MachineSnapshots): void {
    const idleMs = snaps.idleMs ?? SESSION_IDLE_MS;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const unsubscribe = this.#deps.state.events.subscribe((event) => {
      if (!event.type.startsWith("process.")) return;
      clearTimeout(timer);
      timer = setTimeout(() => void this.saveSession(true), idleMs);
    });
    const doc = (globalThis as { document?: Document }).document;
    const onVisibility = (): void => {
      if (doc?.visibilityState === "hidden") void this.saveSession();
    };
    doc?.addEventListener("visibilitychange", onVisibility);
    this.#stopSession = () => {
      clearTimeout(timer);
      unsubscribe();
      doc?.removeEventListener("visibilitychange", onVisibility);
    };
  }

  async #shutdown(): Promise<void> {
    const deps = this.#deps;
    deps.cron.close();
    this.#stopSession?.();
    this.#stopSession = null;
    if (this.#halted && this.#adapter !== null) {
      // Live processes can only answer TERM with a running CPU.
      await this.#adapter.run().catch(deps.onError);
      this.#halted = false;
    }
    deps.gate.open();
    const live = deps.state.list("process").filter((p) => !isTerminal(p.inspect().status) && p.caps.cancel !== false);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<void>((resolve) => (timer = setTimeout(resolve, PROCESS_CANCEL_MS)));
    await Promise.race([Promise.all(live.map((p) => p.cancel("machine shutdown").catch(() => undefined))), late]);
    clearTimeout(timer);
    // After the cancels: a clean snapshot restores without REAP. A process that
    // outlived PROCESS_CANCEL_MS marks it live, and the restore REAPs it. A save that
    // started before the cancels (hidden page, idle timer) is stale once they are done:
    // wait for the whole save, then take a fresh one from the settled machine.
    await this.#sessionP.catch(() => undefined);
    await this.saveSession();
    await this.#saving;
    this.#offPool?.();
    this.#offPool = null;
    deps.exec.machineDown("the machine shut down");
    deps.gate.close("shutdown");
    await this.#teardown();
    deps.gate.kill();
    if (this.inspect().detail.phase !== "down") this.#phase("down");
  }

  async #teardown(): Promise<void> {
    const adapter = this.#adapter;
    this.#adapter = null;
    this.#guest = null;
    if (adapter !== null) await adapter.destroy().catch(this.#deps.onError);
  }
}
