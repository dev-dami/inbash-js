/** Db selection and the lazy proxy: nothing opens before open(); calls wait for it. */
import { describe, expect, it, vi } from "vitest";
import { createLazyDb, type DbOpeners, type LazyDbOptions } from "../../src/runtime/assemble/db.ts";
import type { Db } from "../../src/runtime/db/index.ts";

const fakeDb = (name: string): Db => ({ name, eventMaxSeq: async () => 7 }) as unknown as Db;

const setup = (overrides: Partial<LazyDbOptions> = {}) => {
  const memory = fakeDb("memory");
  const worker = fakeDb("worker");
  const openers = { memory: vi.fn(async () => memory), worker: vi.fn(async () => worker) } satisfies DbOpeners;
  const afterOpen = vi.fn(async () => {});
  const lazy = createLazyDb({ node: false, storage: "persistent", scope: "default", afterOpen, openers, ...overrides });
  return { lazy, openers, afterOpen, memory, worker };
};

describe("createLazyDb", () => {
  it("opens nothing until open(), then opens once and runs afterOpen before ready", async () => {
    const { lazy, openers, afterOpen, worker } = setup();
    expect(lazy.opened()).toBeNull();
    expect(openers.worker).not.toHaveBeenCalled();
    const first = lazy.open();
    expect(lazy.open()).toBe(first);
    expect(await lazy.ready).toBe(worker);
    expect(afterOpen).toHaveBeenCalledWith(worker);
    expect(openers.worker).toHaveBeenCalledTimes(1);
  });

  it("an injected db wins and is not owned", async () => {
    const injected = fakeDb("injected");
    const { lazy, openers } = setup({ injected, node: true });
    expect(await lazy.open()).toBe(injected);
    expect(lazy.owned).toBe(false);
    expect(openers.memory).not.toHaveBeenCalled();
    expect(openers.worker).not.toHaveBeenCalled();
  });

  it("Node opens the in-process memory db", async () => {
    const { lazy, openers, memory } = setup({ node: true });
    expect(await lazy.open()).toBe(memory);
    expect(lazy.owned).toBe(true);
    expect(openers.worker).not.toHaveBeenCalled();
  });

  it("browsers open the worker: persistent in .inbash / .inbash-<scope>, memory otherwise", async () => {
    const persistent = setup();
    await persistent.lazy.open();
    expect(persistent.openers.worker).toHaveBeenCalledWith({ directory: ".inbash" }, "default");

    const scoped = setup({ scope: "a" });
    await scoped.lazy.open();
    expect(scoped.openers.worker).toHaveBeenCalledWith({ directory: ".inbash-a" }, "a");

    const memory = setup({ storage: "memory", scope: "b" });
    await memory.lazy.open();
    expect(memory.openers.worker).toHaveBeenCalledWith({ memory: true }, "b");
  });

  it("resolves sqliteWasmUrl to an absolute wasmUrl", async () => {
    const { lazy, openers } = setup({ sqliteWasmUrl: "https://cdn.example/sqlite3.wasm" });
    await lazy.open();
    expect(openers.worker).toHaveBeenCalledWith({ directory: ".inbash", wasmUrl: "https://cdn.example/sqlite3.wasm" }, "default");
  });

  it("proxy calls wait for the open and are not thenable", async () => {
    const real = { eventMaxSeq: vi.fn(async () => 3) } as unknown as Db;
    const { lazy } = setup({ injected: real });
    expect((lazy.db as unknown as { then?: unknown }).then).toBeUndefined();
    let settled = false;
    const call = lazy.db.eventMaxSeq().then((n) => ((settled = true), n));
    await new Promise((r) => setTimeout(r, 5));
    expect(settled).toBe(false);
    void lazy.open();
    expect(await call).toBe(3);
  });

  it("a failed open rejects ready", async () => {
    const openers: DbOpeners = { memory: async () => Promise.reject(new Error("no sqlite")), worker: vi.fn() };
    const lazy = createLazyDb({ node: true, storage: "memory", scope: "default", afterOpen: async () => {}, openers });
    await expect(lazy.open()).rejects.toThrow("no sqlite");
    await expect(lazy.ready).rejects.toThrow("no sqlite");
  });
});
