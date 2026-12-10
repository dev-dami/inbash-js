/**
 * The machine controller (`machine:main`): boot / halt-cpu / run-cpu / shutdown.
 * It is the dispatch source, so it is built before every other piece.
 *
 *   start:  prepare (open storage) -> fetching-image -> booting -> ready, then
 *           gate.open(), exec.machineUp(), cron.open().
 *   pause:  driver.halt(), gate.close() (spawns queue until resume).
 *   resume: driver.run(), gate.open(), cron.wake().
 *   cancel: cron.close(), cancel live processes (they have no parent, so the
 *           cascade does not reach them), exec.machineDown(), driver.destroy().
 *
 * @internal
 */
import { ControllerMachine } from "../../core/machine.ts";
import { isTerminal, serializeError } from "../../core/controller.ts";
import type { Caps, MachineDetail, MachinePhase, Verb } from "../../core/controller.ts";
import type { StateWriter } from "../../core/state.ts";
import type { GuestNetwork, KernelDriver, KernelDriverFactory } from "../../kernel/driver.ts";
import { agentGuest, type Guest } from "../../kernel/guest.ts";
import type { ResolvedImage } from "../../rootfs/image.ts";
import type { CronRuntime } from "../cron/controller.ts";
import type { ExecRuntime } from "../exec/index.ts";
import type { GuestGate } from "./gate.ts";

const MACHINE_CAPS: Caps<"machine"> = { start: "boot", pause: "halt-cpu", resume: "run-cpu", cancel: "shutdown" };
/** How long shutdown waits for a live process to honour TERM/KILL before settling it machine-down. */
const PROCESS_CANCEL_MS = 5_000;

export interface MachineDeps {
  readonly state: StateWriter;
  readonly memoryBytes: number;
  readonly role: "leader" | "follower";
  readonly network: GuestNetwork;
  readonly gate: GuestGate;
  /** A driver factory, or a ready Guest (tests). */
  readonly kernel: KernelDriverFactory | { readonly guest: Guest };
  /** Resolve the image; only called with a driver. */
  readonly image: (signal: AbortSignal) => Promise<ResolvedImage>;
  /** Runs first on start: wait for a previous runtime's shutdown, open storage. */
  readonly prepare?: () => Promise<void>;
  readonly exec: Pick<ExecRuntime, "machineUp" | "machineDown">;
  readonly cron: Pick<CronRuntime, "open" | "wake" | "close">;
  readonly handshakeMs?: number;
  readonly onError: (error: unknown) => void;
}

export class MachineController extends ControllerMachine<"machine"> {
  readonly #deps: MachineDeps;
  #driver: KernelDriver | null = null;
  #halted = false;

  constructor(deps: MachineDeps) {
    const detail: MachineDetail = {
      phase: "down",
      memoryBytes: deps.memoryBytes,
      image: { id: "", bytesFetched: 0, bytesTotal: null },
      bootMs: null,
      role: deps.role,
    };
    super(deps.state, { id: "machine:main", kind: "machine", caps: MACHINE_CAPS, label: "main", detail });
    this.#deps = deps;
  }

  #phase(phase: MachinePhase, patch: Partial<MachineDetail> = {}, note: string | null = null): void {
    this.update({ detail: { ...this.inspect().detail, ...patch, phase } }, [{ type: "machine.phase", data: { phase, detail: note } }]);
  }

  protected async effect(verb: Verb, _reason: string | null, signal: AbortSignal): Promise<void> {
    if (verb === "start") return this.#start(signal);
    if (verb === "pause") {
      await this.#driver?.halt();
      this.#halted = true;
      this.#deps.gate.close();
      this.#phase("halted");
      return;
    }
    if (verb === "resume") {
      await this.#driver?.run();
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
      if ("guest" in deps.kernel) {
        deps.gate.attach(deps.kernel.guest);
        this.#phase("booting", { image: { id: "injected", bytesFetched: 0, bytesTotal: null } });
        await deps.kernel.guest.handshake("cold", deps.handshakeMs);
      } else {
        this.#phase("fetching-image");
        const image = await deps.image(signal);
        const bytes = image.manifest.kernel.bytes + image.manifest.initrd.bytes;
        signal.throwIfAborted();
        this.#phase("booting", { image: { id: image.manifest.id, bytesFetched: bytes, bytesTotal: bytes } });
        const driver = await deps.kernel();
        this.#driver = driver;
        const guest = agentGuest(driver);
        deps.gate.attach(guest);
        await driver.boot({ image, memoryBytes: deps.memoryBytes, network: deps.network, signal });
        signal.throwIfAborted();
        await guest.handshake("cold", deps.handshakeMs ?? 120_000);
      }
      signal.throwIfAborted();
      this.#phase("ready", { bootMs: Math.round(performance.now() - t0) });
      deps.gate.open();
      deps.exec.machineUp();
      await deps.cron.open();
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

  async #shutdown(): Promise<void> {
    const deps = this.#deps;
    deps.cron.close();
    if (this.#halted && this.#driver !== null) {
      // Live processes can only answer TERM with a running CPU.
      await this.#driver.run().catch(deps.onError);
      this.#halted = false;
    }
    deps.gate.open();
    const live = deps.state.list("process").filter((p) => !isTerminal(p.inspect().status) && p.caps.cancel !== false);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<void>((resolve) => (timer = setTimeout(resolve, PROCESS_CANCEL_MS)));
    await Promise.race([Promise.all(live.map((p) => p.cancel("machine shutdown").catch(() => undefined))), late]);
    clearTimeout(timer);
    deps.exec.machineDown("the machine shut down");
    deps.gate.close("shutdown");
    await this.#teardown();
    deps.gate.kill();
    if (this.inspect().detail.phase !== "down") this.#phase("down");
  }

  async #teardown(): Promise<void> {
    const driver = this.#driver;
    this.#driver = null;
    if (driver !== null) await driver.destroy().catch(this.#deps.onError);
  }
}
