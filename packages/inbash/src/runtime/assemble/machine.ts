/**
 * The machine controller as boot() builds it: image download progress in
 * `detail.image` while `fetching-image`, and a crash watch on the kernel adapter.
 *
 * `kernel` is any KernelSource (assemble/kernel.ts): an adapter, an adapter factory,
 * a driver factory (compatibility) or a ready guest.
 *
 * Crash watch: an adapter whose machine dies after boot (v86 worker crash) calls `onCrash`,
 * which tears the pieces down (lifecycle) and ends with `machine.crashed()`. A death while
 * restoring a snapshot is not a crash: start tries the next snapshot on a fresh adapter.
 */
import { ControllerError, isTerminal, serializeError } from "../../core/controller.ts";
import { V86_CAPS, type Capabilities, type KernelAdapter } from "../../kernel/adapter.ts";
import type { ImageSource } from "../../rootfs/image.ts";
import { MachineController, type MachineDeps } from "../machine/controller.ts";
import { createImageLoader } from "./image.ts";
import { resolveKernel, type KernelPlan, type KernelSource } from "./kernel.ts";

export class Machine extends MachineController {
  #plan: KernelPlan | null = null;
  #onAdapter: ((adapter: KernelAdapter) => void) | null = null;

  /** @internal Set once by createMachine. */
  wire(plan: KernelPlan, onAdapter: (adapter: KernelAdapter) => void): void {
    this.#plan = plan;
    this.#onAdapter = onAdapter;
  }

  /**
   * The kernel's capabilities: the running adapter's, else the configured instance's; null before a factory ran.
   * An injected `{ guest }` reports the guest's declared `caps`, else V86_CAPS: it is trusted to support
   * signals (pause/resume) unless it says otherwise.
   */
  capabilities(): Capabilities | null {
    const plan = this.#plan;
    if (plan !== null && "guest" in plan) return plan.guest.caps ?? V86_CAPS;
    return this.kernelCaps() ?? (plan !== null && "caps" in plan ? plan.caps() : null);
  }

  protected override onAdapter(adapter: KernelAdapter): void {
    this.#onAdapter?.(adapter);
  }

  /** True while the machine is fetching its image. */
  fetchingImage(): boolean {
    return this.inspect().detail.phase === "fetching-image";
  }

  /** Record image download progress in `detail.image`, with a machine.phase event. */
  imageFetched(fetched: number, total: number): void {
    const detail = this.inspect().detail;
    this.update({ detail: { ...detail, image: { ...detail.image, bytesFetched: fetched, bytesTotal: total } } }, [
      { type: "machine.phase", data: { phase: "fetching-image", detail: `${fetched}/${total} bytes` } },
    ]);
  }

  /** The emulator died on its own (driver `onDown`): failed, code machine-down. Returns false if already terminal. */
  crashed(error: Error): boolean {
    const cause = new ControllerError("machine-down", this.id, `the machine is down: ${error.message}`);
    return (
      this.finish("failed", serializeError(cause), { detail: { ...this.inspect().detail, phase: "down" } }, [
        { type: "machine.phase", data: { phase: "down", detail: error.message } },
      ]) !== null
    );
  }
}

export interface MachineAssembly extends Omit<MachineDeps, "kernel" | "image"> {
  readonly kernel: KernelSource | undefined;
  readonly image: ImageSource | undefined;
  /** The machine died after boot (not while restoring, not once terminal). */
  readonly onCrash: (error: Error) => void;
}

export function createMachine({ kernel, image, onCrash, ...deps }: MachineAssembly): Machine {
  const plan = resolveKernel(kernel, deps.handshakeMs, deps.restoreHandshakeMs);
  const watch = (adapter: KernelAdapter): void => {
    adapter.onDown((error) => {
      if (isTerminal(machine.inspect().status) || machine.inspect().detail.phase === "restoring") return;
      onCrash(error);
    });
  };
  const loader = createImageLoader({
    source: image,
    fetching: () => machine.fetchingImage(),
    commit: (fetched, total) => machine.imageFetched(fetched, total),
  });
  const machine: Machine = new Machine({ ...deps, kernel: plan, image: loader.load });
  machine.wire(plan, watch);
  return machine;
}
