/**
 * The wire between tabs of one scope (ARCHITECTURE.md §5): BroadcastChannel `inbash:<scope>`.
 * Every message is structured-clone data. The leader assigns seq; followers never invent one.
 *
 *   follower -> leader   hello, call (a dispatch of an OpEnvelope, or a named rpc for reads)
 *   leader -> follower   welcome (full snapshot set), events (seq-ordered batch), reply, leader, bye
 *
 * Trust: every tab is the same origin and the same app, so a relayed envelope keeps the
 * `trust` and `grants` the caller put on it. The leader only rewrites `origin` to `tab:<id>`.
 */
import type { AnySnapshot, SerializedError } from "../../core/controller.ts";
import type { RuntimeEvent } from "../../core/events.ts";
import type { OpEnvelope } from "../../core/ops.ts";
import type { NetPolicy } from "../network.ts";
import type { ExecResult } from "../process.ts";

/** A controller as the follower mirrors it: its snapshot plus the (static) caps. */
export interface Entry {
  readonly snapshot: AnySnapshot;
  readonly caps: Readonly<Record<string, string | false>>;
}

/** One committed event, with the source controller's snapshot when its rev moved. */
export interface Wire {
  readonly event: RuntimeEvent;
  readonly entry?: Entry;
}

export type Call =
  | { readonly k: "dispatch"; readonly envelope: OpEnvelope }
  | { readonly k: "rpc"; readonly name: string; readonly args: readonly unknown[] };

export type Message =
  | { readonly t: "hello"; readonly from: string }
  | { readonly t: "welcome"; readonly to: string; readonly leader: string; readonly seq: number; readonly controllers: readonly Entry[]; readonly policy: NetPolicy }
  | { readonly t: "leader"; readonly leader: string }
  | { readonly t: "bye"; readonly leader: string }
  | { readonly t: "events"; readonly leader: string; readonly batch: readonly Wire[] }
  | { readonly t: "call"; readonly from: string; readonly cid: string; readonly call: Call }
  | { readonly t: "reply"; readonly to: string; readonly cid: string; readonly ok: true; readonly value: unknown; readonly entries: readonly Entry[] }
  | { readonly t: "reply"; readonly to: string; readonly cid: string; readonly ok: false; readonly error: SerializedError; readonly result?: ExecResult };

export function isMessage(value: unknown): value is Message {
  if (typeof value !== "object" || value === null) return false;
  const t = (value as { t?: unknown }).t;
  return t === "hello" || t === "welcome" || t === "leader" || t === "bye" || t === "events" || t === "call" || t === "reply";
}
