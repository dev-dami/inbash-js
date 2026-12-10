/**
 * The machine controller as boot() builds it: image download progress in
 * `detail.image` while `fetching-image`, and a crash watch on the kernel driver.
 *
 * Crash watch: a driver that dies after boot (v86 worker crash) calls `onCrash`, which
 * tears the pieces down (lifecycle) and ends with `machine.crashed()`. A death while
 * restoring a snapshot is not a crash: start tries the next snapshot on a fresh driver.
 */
import { ControllerError, isTerminal, serializeError } from "../../core/controller.ts";
import type { Guest } from "../../kernel/guest.ts";
import type { KernelDriverFactory } from "../../kernel/driver.ts";
import type { ImageSource } from "../../rootfs/image.ts";
import { MachineController, type MachineDeps } from "../machine/controller.ts";
import { createImageLoader } from "./image.ts";

type Kernel = KernelDriverFactory | { readonly guest: Guest };

export class Machine extends MachineController {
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
  readonly kernel: Kernel;
  readonly image: ImageSource | undefined;
  /** The driver died after boot (not while restoring, not once terminal). */
  readonly onCrash: (error: Error) => void;
}

export function createMachine({ kernel, image, onCrash, ...deps }: MachineAssembly): Machine {
  const watch = (factory: Kernel): Kernel => {
    if (typeof factory !== "function") return factory;
    return async () => {
      const driver = await factory();
      driver.onDown?.((error) => {
        if (isTerminal(machine.inspect().status) || machine.inspect().detail.phase === "restoring") return;
        onCrash(error);
      });
      return driver;
    };
  };
  const loader = createImageLoader({
    source: image,
    fetching: () => machine.fetchingImage(),
    commit: (fetched, total) => machine.imageFetched(fetched, total),
  });
  const machine: Machine = new Machine({ ...deps, kernel: watch(kernel), image: loader.load });
  return machine;
}
