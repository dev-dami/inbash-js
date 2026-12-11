/**
 * Kernel error type and driver identity. A leaf module: the worker entry, the
 * worker proxy and the in-process driver all import it without importing each other.
 */
export type KernelErrorCode = "memory" | "bios" | "boot-timeout" | "state-mismatch" | "destroyed";

export class KernelError extends Error {
  readonly code: KernelErrorCode;
  constructor(code: KernelErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

/** Driver identity; part of the snapshot key. */
export const V86_DRIVER_NAME = "v86@0.5.494";
