// The worker protocol runs here without a browser. OPFS / opfs-sahpool itself is
// not exercised in Node: the handler is given an in-memory opener instead.
import { describe, expect, it } from "vitest";
import { connectDb, createHandler, SCHEMA_VERSION, type DbResponse, type PortLike } from "../../src/runtime/db/index.ts";
import { openMemoryCore, loadSqlite } from "../../src/runtime/db/sqlite.ts";

const memoryOpener = (release?: () => void) => async () => ({ db: openMemoryCore(await loadSqlite(), () => 5_000), ...(release ? { release } : {}) });

describe("worker handler (direct)", () => {
  it("requires open first, then serves typed requests", async () => {
    const handle = createHandler(memoryOpener());
    const early = await handle({ id: 1, method: "kvGet", args: ["ns", "k"] });
    expect(early).toMatchObject({ id: 1, ok: false, error: { code: "closed" } });

    expect(await handle({ id: 2, method: "open", args: [{ filename: "/x.sqlite3" }] })).toEqual({ id: 2, ok: true, result: SCHEMA_VERSION });
    expect(await handle({ id: 3, method: "kvSet", args: ["ns", "k", { a: 1 }, { ttl: 1 }] })).toMatchObject({
      id: 3,
      ok: true,
      result: { ok: true, entry: { rev: 1, expiresAt: 6_000 } },
    });
    expect(await handle({ id: 4, method: "kvGet", args: ["ns", "k"] })).toMatchObject({ ok: true, result: { value: { a: 1 } } });
    expect(await handle({ id: 5, method: "kvSet", args: ["ns", "k", Number.NaN] })).toMatchObject({
      id: 5,
      ok: false,
      error: { code: "not-json" },
    });
  });

  it("close releases the backing store (sahpool pauseVfs) and allows reopen", async () => {
    let released = 0;
    const handle = createHandler(memoryOpener(() => void released++));
    await handle({ id: 1, method: "open", args: [{}] });
    expect(await handle({ id: 2, method: "close", args: [] })).toEqual({ id: 2, ok: true, result: null });
    expect(released).toBe(1);
    expect(await handle({ id: 3, method: "kvGet", args: ["ns", "k"] })).toMatchObject({ ok: false, error: { code: "closed" } });
    expect(await handle({ id: 4, method: "open", args: [{}] })).toMatchObject({ ok: true });
  });

  it("rejects malformed messages and unknown methods", async () => {
    const handle = createHandler(memoryOpener());
    expect(await handle({ id: 1, method: "drop", args: [] })).toMatchObject({ id: 1, ok: false, error: { code: "bad-request" } });
    expect(await handle("nope")).toMatchObject({ id: -1, ok: false, error: { code: "bad-request" } });
    expect(await handle({ id: 2, method: "kvGet" })).toMatchObject({ id: 2, ok: false, error: { code: "bad-request" } });
  });
});

describe("client over a MessageChannel", () => {
  it("round-trips through structured clone and rebuilds DbError", async () => {
    const { port1, port2 } = new MessageChannel();
    const handle = createHandler(memoryOpener());
    port1.onmessage = async (e: MessageEvent<unknown>) => {
      const response: DbResponse = await handle(e.data);
      port1.postMessage(response);
    };
    const db = await connectDb(port2 as PortLike, { filename: "/inbash.sqlite3" });
    expect(await db.schemaVersion()).toBe(SCHEMA_VERSION);
    await db.kvSet("ns", "k", [1, "two"]);
    expect((await db.kvGet("ns", "k"))?.value).toEqual([1, "two"]);
    await expect(db.kvSet("ns", "k", { f: undefined } as never)).rejects.toMatchObject({ name: "DbError", code: "not-json" });
    await db.close();
    await expect(db.kvGet("ns", "k")).rejects.toMatchObject({ code: "closed" });
    port1.close();
  });
});
