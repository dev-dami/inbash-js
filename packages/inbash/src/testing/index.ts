/**
 * inbash/testing. TEST DOUBLES ONLY.
 *
 * `TestGuest` implements `Guest` with scripted responses keyed by the
 * *canonical Command* (never by parsing shell). It does not run anything and
 * is not a shell. Use it for controller unit tests; anything that claims
 * Linux behaviour must be tested against real v86 (vitest project "kernel").
 */
import type { Command } from "../core/command.ts";
import type { Signal } from "../core/controller.ts";
import type { Guest, GuestRpcCall, GuestRpcResult } from "../kernel/guest.ts";

export interface Scripted {
  readonly stdout?: string;
  readonly stderr?: string;
  readonly exitCode?: number;
  /** Delay before exit, ms (virtual time when the test uses fake timers). */
  readonly durationMs?: number;
  /** Never exit until signalled (for pause/cancel tests). */
  readonly hang?: boolean;
}

export interface TestGuest extends Guest {
  /** Register the response for one command. Unscripted commands exit 127 with a clear stderr. */
  readonly script: (command: Command, response: Scripted) => void;
  /** Signals received, in order, for assertions. */
  readonly signals: () => readonly { readonly id: string; readonly signal: Signal }[];
  /** Simulate a guest CLI call (inbash store/fetch). */
  readonly rpc: (call: Omit<GuestRpcCall, "n">) => Promise<GuestRpcResult>;
}

export function createTestGuest(): TestGuest {
  throw new Error("not implemented");
}
