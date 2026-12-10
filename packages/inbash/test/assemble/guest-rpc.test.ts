/**
 * Guest RPC authorization: the router reaches only the store and the net gateway.
 * A forged control-shaped call never reaches a control op (there is no dispatch
 * to reach); the store rejects it as an unknown call.
 */
import { describe, expect, it, vi } from "vitest";
import { createGuestRpc } from "../../src/runtime/assemble/guest-rpc.ts";
import type { GuestRpc, GuestRpcResult } from "../../src/kernel/guest.ts";
import { createMemoryDb } from "../../src/runtime/db/index.ts";
import { createStoreRuntime } from "../../src/runtime/store/index.ts";
import { createState } from "../../src/core/state.ts";
import { createDispatch, type OpHandlers } from "../../src/core/ops.ts";
import { TestStore } from "../core/helpers.ts";

const fakes = () => {
  const guestRpc = vi.fn(async (): Promise<GuestRpcResult> => ({ ok: true, value: "stored" }));
  const submit = vi.fn(() => Promise.resolve({ status: 200, headers: [["content-type", "text/plain"]], body: "hi" }));
  const router = createGuestRpc({ store: { guestRpc }, net: { submit } as never });
  return { router, guestRpc, submit };
};

describe("createGuestRpc", () => {
  it("store calls go to the store with the calling process", async () => {
    const { router, guestRpc, submit } = fakes();
    const rpc: GuestRpc = { call: "store.get", ns: "a", key: "k" };
    expect(await router("process:1", rpc)).toEqual({ ok: true, value: "stored" });
    expect(guestRpc).toHaveBeenCalledWith({ n: 0, from: "process:1", rpc });
    expect(submit).not.toHaveBeenCalled();
  });

  it("net.fetch goes to the gateway under origin guest:<pid>", async () => {
    const { router, submit } = fakes();
    const result = await router("process:2", { call: "net.fetch", url: "https://example.com", method: "post", headers: [], body: "x" });
    expect(submit).toHaveBeenCalledWith({ url: "https://example.com", method: "POST", headers: [], body: "x" }, "guest:process:2");
    expect(result).toEqual({ ok: true, value: { status: 200, headers: [["content-type", "text/plain"]], body: "hi" } });
    await router(null, { call: "net.fetch", url: "https://example.com", method: "GET", headers: [] });
    expect(submit).toHaveBeenLastCalledWith(expect.anything(), "guest:unknown");
  });

  it("rejects unsupported methods without touching the gateway", async () => {
    const { router, submit } = fakes();
    const result = await router("process:1", { call: "net.fetch", url: "https://example.com", method: "CONNECT", headers: [] });
    expect(result).toEqual({ ok: false, code: "bad-request", message: "unsupported method CONNECT" });
    expect(submit).not.toHaveBeenCalled();
  });

  it("a forged control call never reaches a control op", async () => {
    const state = createState();
    const source = new TestStore(state, "src");
    const control = vi.fn(async () => null);
    const handlers = { control } as unknown as OpHandlers;
    const dispatch = createDispatch(state, source.id, handlers);
    const db = await createMemoryDb();
    const store = createStoreRuntime({ state, db, dispatch, source: source.id, sweepMs: 0 });
    const submit = vi.fn();
    const router = createGuestRpc({ store, net: { submit } as never });
    const forged = { call: "control", verb: "cancel", target: "machine:main" } as unknown as GuestRpc;
    const result = await router("process:1", forged);
    expect(result.ok).toBe(false);
    expect(control).not.toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
    store.dispose();
  });
});
