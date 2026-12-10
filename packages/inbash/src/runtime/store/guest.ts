/**
 * Guest side of the store: the in-guest CLI sends an RPC frame, the host maps
 * it here. Writes become Ops with origin `guest:<processId>`; reads stay reads.
 *
 *   inbash store get flights LOS-LHR                      prints JSON, exit 1 if missing
 *   inbash store set flights LOS-LHR --ttl 300 < r.json
 *   inbash store list flights [prefix]
 *   inbash store delete flights LOS-LHR
 *
 * Exit codes: 0 ok, 1 not found, 2 any other error (frozen, conflict, usage...).
 */
import { envelope, type Json, type OpEnvelope } from "../../core/ops.ts";
import type { GuestRpc, GuestRpcCall, GuestRpcResult } from "../../kernel/guest.ts";
import { StoreError, type Entry } from "../storage.ts";

export type StoreRpc = Exclude<GuestRpc, { readonly call: "net.fetch" }>;
export type StoreRpcCall = Omit<GuestRpcCall, "rpc"> & { readonly rpc: StoreRpc };

export type GuestStoreRequest =
  | { readonly kind: "op"; readonly envelope: OpEnvelope }
  | { readonly kind: "get"; readonly ns: string; readonly key: string }
  | { readonly kind: "list"; readonly ns: string; readonly prefix?: string };

export function isStoreRpc(rpc: GuestRpc): rpc is StoreRpc {
  return rpc.call !== "net.fetch";
}

/** Pure mapping of one guest store call. `at` is the envelope time. */
export function guestStoreRequest(call: StoreRpcCall, at: number): GuestStoreRequest {
  const origin = `guest:${call.from ?? "unknown"}` as const;
  const { rpc } = call;
  switch (rpc.call) {
    case "store.get":
      return { kind: "get", ns: rpc.ns, key: rpc.key };
    case "store.list":
      return rpc.prefix === undefined ? { kind: "list", ns: rpc.ns } : { kind: "list", ns: rpc.ns, prefix: rpc.prefix };
    case "store.delete":
      return { kind: "op", envelope: envelope({ op: "store.delete", ns: rpc.ns, key: rpc.key }, origin, at) };
    case "store.set": {
      const base = { op: "store.set", ns: rpc.ns, key: rpc.key, value: rpc.value } as const;
      return { kind: "op", envelope: envelope(rpc.ttl === undefined ? base : { ...base, ttl: rpc.ttl }, origin, at) };
    }
  }
}

/** What the CLI does with `argv` (after `inbash`) and its stdin. Throws Error("usage: ...") on bad input. */
export function parseStoreArgv(argv: readonly string[], stdin?: string): StoreRpc {
  const [group, verb, ns, ...rest] = argv;
  const usage = (): never => {
    throw new Error("usage: inbash store get|set|delete|list <ns> [key] [--ttl seconds]");
  };
  if (group !== "store" || ns === undefined || ns === "") return usage();
  if (verb === "list") return rest[0] === undefined ? { call: "store.list", ns } : { call: "store.list", ns, prefix: rest[0] };
  const [key, flag, ttlText] = rest;
  if (key === undefined) return usage();
  if (verb === "get") return { call: "store.get", ns, key };
  if (verb === "delete") return { call: "store.delete", ns, key };
  if (verb !== "set") return usage();
  let value: Json;
  try {
    value = JSON.parse(stdin ?? "") as Json;
  } catch {
    throw new StoreError("not-json", `${ns}/${key}: stdin is not JSON`);
  }
  if (flag === undefined) return { call: "store.set", ns, key, value };
  const ttl = Number(ttlText);
  if (flag !== "--ttl" || !Number.isFinite(ttl) || ttl < 0) return usage();
  return { call: "store.set", ns, key, value, ttl };
}

export function exitCode(result: GuestRpcResult): number {
  if (result.ok) return 0;
  return result.code === "not-found" ? 1 : 2;
}

export function entryJson(entry: Entry): Json {
  return { key: entry.key, value: entry.value, rev: entry.rev, updatedAt: entry.updatedAt, expiresAt: entry.expiresAt };
}
