// card FS: createFs (runtime.fs) over a real v86 guest; perf against a raw port-1 transfer.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createHash, randomBytes } from "node:crypto";
import { createFs, FsError, type FsApi, type FsWatchEvent } from "../../src/runtime/fs.ts";
import { sha256 } from "../../src/runtime/sha256.ts";
import { bootMachine, run, type Machine } from "./helpers.ts";

let m: Machine;
let fs: FsApi;
const events: { path: string; size: number; sha256: string }[] = [];
const report: Record<string, unknown> = {};
const hex = (b: Uint8Array): string => createHash("sha256").update(b).digest("hex");

beforeAll(async () => {
  m = await bootMachine();
  await m.guest.handshake("cold", 120_000);
  fs = createFs({ guest: async () => m.guest.fs!, emit: (e) => void events.push(e) });
});
afterAll(async () => {
  await m?.driver.destroy();
  console.log("FS measurements", JSON.stringify(report));
});

describe("sha256", () => {
  it("matches node:crypto across split points and lengths", () => {
    for (const n of [0, 1, 55, 56, 63, 64, 65, 119, 120, 1000, 100_000]) {
      const d = randomBytes(n);
      const h = sha256();
      for (let o = 0; o < n; o += 37) h.update(d.subarray(o, o + 37));
      expect(h.digest()).toBe(hex(d));
    }
  });
});

describe("createFs on v86", () => {
  it("1 MiB writeFile/readFile: sha equal, time within ratio of a raw port transfer", async () => {
    const data = randomBytes(1024 * 1024);
    // Raw baseline: one 1 MiB guest->host RPCQ frame on port 1 (the bridge's own path).
    const rawN = 1024 * 1024;
    const tag = 4242;
    await run(m.guest, `head -c ${rawN} /dev/urandom > /tmp/inbash/rpc/${tag}.q`);
    let got = 0;
    const t0 = performance.now();
    const raw = new Promise<number>((resolve) => {
      const off = m.driver.onBulk((b) => {
        got += b.length;
        if (got >= 32 + rawN) (off(), resolve(performance.now() - t0));
      }, 1);
    });
    await run(m.guest, `echo ${tag} ${rawN} 1<>/tmp/inbash/rpcq.fifo`);
    const rawMs = await raw;
    await run(m.guest, `rm -f /tmp/inbash/rpc/${tag}.*`);
    const tw = performance.now();
    const w = await fs.writeFile("/tmp/p/one.bin", data, { mkdirp: true });
    const writeMs = performance.now() - tw;
    expect(w).toEqual({ size: data.length, sha256: hex(data) });
    const tr = performance.now();
    const back = await fs.readFile("/tmp/p/one.bin");
    const readMs = performance.now() - tr;
    expect(hex(back)).toBe(hex(data));
    Object.assign(report, { rawMs: Math.round(rawMs), writeMs: Math.round(writeMs), readMs: Math.round(readMs) });
    // Ratio to the raw port transfer, plus a generous ceiling for slow CI.
    expect(writeMs).toBeLessThan(Math.max(10 * rawMs, 20_000));
    expect(readMs).toBeLessThan(Math.max(10 * rawMs, 20_000));
  });

  it("5 MiB ReadableStream write", async () => {
    const data = randomBytes(5 * 1024 * 1024);
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        for (let o = 0; o < data.length; o += 300_000) c.enqueue(new Uint8Array(data.subarray(o, o + 300_000)));
        c.close();
      },
    });
    const t = performance.now();
    const w = await fs.writeFile("/tmp/p/stream.bin", stream);
    report.stream5MiBMs = Math.round(performance.now() - t);
    expect(w).toEqual({ size: data.length, sha256: hex(data) });
    expect(hex(await fs.readFile("/tmp/p/stream.bin"))).toBe(hex(data));
  });

  it("string/utf8, mode, stat, null stat, rename, rm, mkdir, errors", async () => {
    await fs.writeFile("/tmp/q/a.txt", "héllo\n", { mkdirp: true, mode: 0o600 });
    expect(await fs.readFile("/tmp/q/a.txt", { encoding: "utf8" })).toBe("héllo\n");
    expect(await fs.stat("/tmp/q/a.txt")).toMatchObject({ type: "file", size: 7, mode: 0o600, uid: 0, path: "/tmp/q/a.txt" });
    expect(await fs.stat("/tmp/q")).toMatchObject({ type: "dir" });
    expect(await fs.stat("/tmp/q/missing")).toBeNull();
    await expect(fs.writeFile("/tmp/nodir/x", "x")).rejects.toMatchObject({ code: "ENOENT" });
    await expect(fs.readFile("/tmp/q/missing")).rejects.toBeInstanceOf(FsError);
    await expect(fs.readFile("rel")).rejects.toMatchObject({ code: "EINVAL" });
    await fs.mkdir("/tmp/q/d/e", { recursive: true });
    await fs.rename("/tmp/q/a.txt", "/tmp/q/d/b.txt");
    expect(await fs.stat("/tmp/q/a.txt")).toBeNull();
    await expect(fs.rm("/tmp/q/d")).rejects.toMatchObject({ code: "EISDIR" });
    await fs.rm("/tmp/q/d", { recursive: true });
    await expect(fs.rm("/tmp/q/d")).rejects.toMatchObject({ code: "ENOENT" });
    await fs.rm("/tmp/q/d", { force: true });
  });

  it("list including a name with a newline", async () => {
    await run(m.guest, "mkdir -p /tmp/ls && cd /tmp/ls && echo a > plain && echo bb > \"$(printf 'we\\nird')\" && mkdir sub && echo c > '.hid|x'");
    const l = await fs.list("/tmp/ls");
    expect(l.map((e) => e.path).sort()).toEqual(["/tmp/ls/.hid|x", "/tmp/ls/plain", "/tmp/ls/sub", "/tmp/ls/we\nird"]);
    expect(l.find((e) => e.path === "/tmp/ls/we\nird")).toMatchObject({ type: "file", size: 3 });
    expect(l.find((e) => e.path === "/tmp/ls/sub")?.type).toBe("dir");
    expect(await fs.list("/tmp/q")).toEqual([]);
  });

  it("watch: create, modify, delete (non-recursive, temp files hidden)", async () => {
    await fs.mkdir("/tmp/wt", { recursive: true });
    const seen: FsWatchEvent[] = [];
    const off = fs.watch("/tmp/wt", (e) => seen.push(e));
    await new Promise((r) => setTimeout(r, 1500));
    await fs.writeFile("/tmp/wt/f.txt", "one");
    await fs.writeFile("/tmp/wt/f.txt", "two");
    await fs.rm("/tmp/wt/f.txt");
    for (let i = 0; i < 40 && !seen.some((e) => e.kind === "delete"); i++) await new Promise((r) => setTimeout(r, 250));
    off();
    report.watch = seen.map((e) => e.kind).join(",");
    expect(seen.every((e) => e.path === "/tmp/wt/f.txt")).toBe(true);
    expect(seen.map((e) => e.kind)).toEqual(["create", "modify", "delete"]);
    expect(seen.some((e) => e.kind === "delete")).toBe(true);
  });

  it("fs.write events carry no content", () => {
    expect(events.length).toBeGreaterThan(3);
    for (const e of events) expect(Object.keys(e).sort()).toEqual(["path", "sha256", "size"]);
  });
});
