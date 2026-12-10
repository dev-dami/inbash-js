// The snapshot store on its own: fs (a temp directory) and memory backends.
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { snapshotStore, type SnapshotKeyParts } from "../../src/rootfs/snapshot.ts";

const PARTS: SnapshotKeyParts = {
  driver: "v86@0.5.494",
  imageId: "img",
  kernelSha256: "k",
  initrdSha256: "i",
  biosSha256: "b",
  agentVersion: "1",
  memoryBytes: 128 * 1024 * 1024,
  network: "gateway",
};

const dirs: string[] = [];
afterAll(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true });
});

const blob = (fill: number, size = 4096): Uint8Array => new Uint8Array(size).fill(fill);
const bytes = (buf: ArrayBuffer): number[] => [...new Uint8Array(buf).slice(0, 2)];

describe.each(["fs", "memory"] as const)("snapshot store (%s)", (backend) => {
  const make = async (compress?: boolean | "golden") => {
    const dir = await mkdtemp(join(tmpdir(), "inbash-snap-"));
    dirs.push(dir);
    return { dir, store: snapshotStore({ scope: "t", backend, dir, ...(compress === undefined ? {} : { compress }) }) };
  };

  it("key: sha256 over every part; memory and network change it", async () => {
    const { store } = await make();
    const k = await store.key(PARTS);
    expect(k).toMatch(/^[0-9a-f]{64}$/);
    expect(await store.key({ ...PARTS })).toBe(k);
    expect(await store.key({ ...PARTS, memoryBytes: PARTS.memoryBytes * 2 })).not.toBe(k);
    expect(await store.key({ ...PARTS, network: "fetch" })).not.toBe(k);
    expect(await store.key({ ...PARTS, agentVersion: "2" })).not.toBe(k);
  });

  it("session saves alternate A/B slots; index.json points at the newest; session beats golden", async () => {
    const { store, dir } = await make();
    const key = await store.key(PARTS);
    expect(await store.loadBest(key, "session")).toBeNull();
    await store.save("golden", key, blob(1), 1);
    const s1 = await store.save("session", key, blob(2), 10);
    const s2 = await store.save("session", key, blob(3), 20);
    expect([s1.file, s2.file]).toEqual(["session-a.v86", "session-b.v86"]);
    expect((await store.save("session", key, blob(4), 30)).file).toBe("session-a.v86");
    const best = await store.loadBest(key, "session");
    expect(best?.info).toMatchObject({ kind: "session", seq: 30, bytes: 4096 });
    expect(bytes(best!.state)).toEqual([4, 4]);
    const golden = await store.loadBest(key, "golden");
    expect(golden?.info.kind).toBe("golden");
    expect(bytes(golden!.state)).toEqual([1, 1]);
    expect(await store.loadBest(key, "off")).toBeNull();
    if (backend === "fs") expect((await readdir(dir)).sort()).toEqual([`golden-${key}.v86`, "index.json", "session-a.v86", "session-b.v86"]);
  });

  it("session blobs are raw by default (restore reads them on every reload); \"golden\" gzips golden only", async () => {
    const plain = (await make()).store;
    const key = await plain.key(PARTS);
    const state = new Uint8Array(1 << 20);
    state.set([7, 8, 9], 1000);
    expect((await plain.save("session", key, state, 1)).gzip).toBe(false);
    const { store } = await make("golden");
    const session = await store.save("session", key, state, 1);
    const golden = await store.save("golden", key, state, 1);
    expect([session.gzip, session.stored]).toEqual([false, 1 << 20]);
    expect(golden.gzip).toBe(true);
    expect(golden.stored).toBeLessThan(golden.bytes / 10);
    expect([...new Uint8Array((await store.loadBest(key, "golden"))!.state).slice(1000, 1003)]).toEqual([7, 8, 9]);
    expect([...new Uint8Array((await store.loadBest(key, "session"))!.state).slice(1000, 1003)]).toEqual([7, 8, 9]);
  });

  it("gzip shrinks a zero-heavy state and round-trips", async () => {
    const { store } = await make(true);
    const key = await store.key(PARTS);
    const state = new Uint8Array(1 << 20);
    state.set([7, 8, 9], 1000);
    const info = await store.save("session", key, state, 1);
    expect(info.gzip).toBe(true);
    expect(info.stored).toBeLessThan(info.bytes / 10);
    const back = new Uint8Array((await store.loadBest(key, "session"))!.state);
    expect(back.byteLength).toBe(1 << 20);
    expect([...back.slice(1000, 1003)]).toEqual([7, 8, 9]);
  });

  it("a different key deletes the stale blobs and falls through to null", async () => {
    const { store } = await make();
    const key = await store.key(PARTS);
    await store.save("golden", key, blob(1), 1);
    await store.save("session", key, blob(2), 2);
    const other = await store.key({ ...PARTS, memoryBytes: 256 * 1024 * 1024 });
    expect(await store.loadBest(other, "session")).toBeNull();
    expect(await store.list()).toEqual([]);
    expect(await store.loadBest(key, "session")).toBeNull();
  });

  it("reject drops a session and the golden is next; prune keeps only the live key", async () => {
    const { store } = await make();
    const key = await store.key(PARTS);
    await store.save("golden", key, blob(1), 1);
    await store.save("session", key, blob(2), 2);
    const best = await store.loadBest(key, "session");
    await store.reject(best!.info);
    expect((await store.loadBest(key, "session"))?.info.kind).toBe("golden");
    await store.save("session", key, blob(5), 3);
    await store.save("session", key, blob(6), 4);
    // The inactive slot (session-a) is dead weight once session-b is live: pruned to save disk.
    expect(await store.prune(key)).toBe(1);
    expect(await store.prune("another")).toBeGreaterThanOrEqual(0);
    expect(await store.list()).toEqual([]);
    expect(await store.usage()).toBeLessThan(100); // only index.json is left
  });

  it.runIf(backend === "fs")("a truncated blob is deleted and the next candidate restores", async () => {
    const { store, dir } = await make();
    const key = await store.key(PARTS);
    await store.save("golden", key, blob(1), 1);
    const s = await store.save("session", key, blob(2), 2);
    await writeFile(join(dir, s.file), new Uint8Array(10));
    const best = await store.loadBest(key, "session");
    expect(best?.info.kind).toBe("golden");
    expect((await readdir(dir)).includes(s.file)).toBe(false);
  });
});
