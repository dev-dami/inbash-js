// card FS: createFs (runtime.fs) over a real v86 guest; perf against a raw port-1 transfer.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createHash, randomBytes } from "node:crypto";
import { createFs, FsError, type FsApi, type FsWatchEvent } from "../../src/runtime/fs.ts";
import { sha256 } from "../../src/runtime/sha256.ts";
import { bootMachine, run, type Machine } from "./helpers.ts";

let m: Machine;
let fs: FsApi;
let fsSmall: FsApi;
const events: { path: string; size: number; sha256: string }[] = [];
const report: Record<string, unknown> = {};
const hex = (b: Uint8Array): string => createHash("sha256").update(b).digest("hex");

beforeAll(async () => {
  m = await bootMachine();
  await m.guest.handshake("cold", 120_000);
  fs = createFs({ guest: async () => m.guest.fs!, emit: (e) => void events.push(e) });
  fsSmall = createFs({ guest: async () => m.guest.fs!, emit: () => {}, watchMaxDirs: 4 });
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
    expect(seen.every((e) => "path" in e && e.path === "/tmp/wt/f.txt")).toBe(true);
    expect(seen.map((e) => e.kind)).toEqual(["create", "modify", "delete"]);
    expect(seen.some((e) => e.kind === "delete")).toBe(true);
  });

  const until = async (cond: () => boolean): Promise<void> => {
    for (let i = 0; i < 40 && !cond(); i++) await new Promise((r) => setTimeout(r, 250));
  };

  it("watch: ready resolves only once inotifyd is armed (no sleep needed)", async () => {
    await fs.mkdir("/tmp/wr", { recursive: true });
    const seen: FsWatchEvent[] = [];
    const off = fs.watch("/tmp/wr", (e) => seen.push(e));
    await off.ready;
    await run(m.guest, "echo x > /tmp/wr/a");
    await until(() => seen.some((e) => e.kind === "create"));
    off();
    expect(seen.filter((e) => e.kind === "create").map((e) => (e as { path: string }).path)).toEqual(["/tmp/wr/a"]);
  });

  it("watch recursive: existing and new subdirectories, and dropped ones", async () => {
    await run(m.guest, "rm -rf /tmp/wrec && mkdir -p /tmp/wrec/a/b");
    const seen: FsWatchEvent[] = [];
    const off = fs.watch("/tmp/wrec", (e) => seen.push(e), { recursive: true });
    await off.ready;
    const has = (kind: string, path: string) => seen.some((e) => e.kind === kind && (e as { path?: string }).path === path);
    await fs.writeFile("/tmp/wrec/a/b/deep.txt", "1");
    await until(() => has("create", "/tmp/wrec/a/b/deep.txt"));
    expect(has("create", "/tmp/wrec/a/b/deep.txt")).toBe(true);
    await fs.mkdir("/tmp/wrec/new/sub", { recursive: true });
    await until(() => has("create", "/tmp/wrec/new"));
    await fs.writeFile("/tmp/wrec/new/sub/f", "2");
    await until(() => has("create", "/tmp/wrec/new/sub/f"));
    expect(has("create", "/tmp/wrec/new/sub/f")).toBe(true);
    await fs.rm("/tmp/wrec/new", { recursive: true });
    await until(() => has("delete", "/tmp/wrec/new"));
    const n = seen.length;
    await run(m.guest, "mkdir -p /tmp/wrec/new/sub && echo z > /tmp/wrec/new/sub/g");
    await until(() => has("create", "/tmp/wrec/new/sub/g"));
    expect(has("create", "/tmp/wrec/new/sub/g")).toBe(true);
    off();
    expect(seen.length).toBeGreaterThan(n);
    expect(seen.some((e) => e.kind === "unknown")).toBe(false);
  });

  it("watch: non-recursive by default (no events from subdirectories)", async () => {
    await run(m.guest, "rm -rf /tmp/wnr && mkdir -p /tmp/wnr/sub");
    const seen: FsWatchEvent[] = [];
    const off = fs.watch("/tmp/wnr", (e) => seen.push(e));
    await off.ready;
    await run(m.guest, "echo 1 > /tmp/wnr/sub/inner; echo 2 > /tmp/wnr/top");
    await until(() => seen.some((e) => e.kind === "create" && (e as { path: string }).path === "/tmp/wnr/top"));
    off();
    expect(seen.some((e) => (e as { path?: string }).path?.includes("inner"))).toBe(false);
  });

  it("watch: a name with a newline gives an unknown event carrying the directory", async () => {
    await run(m.guest, "rm -rf /tmp/wnl && mkdir -p /tmp/wnl");
    const seen: FsWatchEvent[] = [];
    const off = fs.watch("/tmp/wnl", (e) => seen.push(e));
    await off.ready;
    await run(m.guest, "echo x > \"$(printf '/tmp/wnl/we\\nird')\"");
    await until(() => seen.some((e) => e.kind === "unknown"));
    off();
    expect(seen.find((e) => e.kind === "unknown")).toEqual({ kind: "unknown", dir: "/tmp/wnl" });
  });

  it("watch recursive: at most maxDirs dirs, then one fs.watch.limit event", async () => {
    await run(m.guest, "rm -rf /tmp/wlim && mkdir -p /tmp/wlim/d1 /tmp/wlim/d2 /tmp/wlim/d3 /tmp/wlim/d4 /tmp/wlim/d5 /tmp/wlim/d6");
    const seen: FsWatchEvent[] = [];
    const off = fsSmall.watch("/tmp/wlim", (e) => seen.push(e), { recursive: true });
    await off.ready;
    await run(m.guest, "mkdir /tmp/wlim/d7");
    await new Promise((r) => setTimeout(r, 1500));
    off();
    expect(seen.filter((e) => e.kind === "fs.watch.limit")).toHaveLength(1);
  });

  it("R1: planted /tmp/.inbash-w* symlinks never get written through (root file sha unchanged)", async () => {
    await run(m.guest, "echo precious > /root/precious && chmod 600 /root/precious && mkdir -p /tmp/pl");
    const before = (await run(m.guest, "sha256sum /root/precious; stat -c %a /root/precious")).stdout;
    const plant = [
      "for i in $(seq 0 300); do ln -sf /root/precious /tmp/.inbash-w$i; done",
      "for i in $(seq 0 300); do ln -sf /root/precious /tmp/pl/.inbash-w$i; done",
      "ln -sf /root/precious /tmp/.inbash-w; ln -sf /root/precious /tmp/.inbash-w.AAAAAA",
    ].join("; ");
    await run(m.guest, plant, undefined, "agent");
    const planted = await run(m.guest, "ls -la /tmp/.inbash-w5 /tmp/pl/.inbash-w5");
    expect(planted.stdout).toContain("/root/precious");
    for (let i = 0; i < 5; i++) {
      await fs.writeFile("/tmp/x", `data${i}`);
      await fs.writeFile("/tmp/pl/x", `data${i}`);
    }
    expect(await fs.readFile("/tmp/x", { encoding: "utf8" })).toBe("data4");
    const after = (await run(m.guest, "sha256sum /root/precious; stat -c %a /root/precious")).stdout;
    expect(after).toBe(before);
    expect((await fs.list("/tmp")).some((e) => /\.inbash-w\d+\./.test(e.path))).toBe(false);
  });

  it("R2: rm refuses / and anything that resolves to it", async () => {
    for (const p of ["/", "/.", "/..", "//", "/./", "/a/..", "/../.."]) {
      await expect(fs.rm(p, { recursive: true, force: true }), p).rejects.toMatchObject({ code: "EINVAL" });
    }
    // Guest-side too: send the raw verb, bypassing the host check.
    for (const p of ["/", "/.", "//", "/a/..", "/x/../.."]) {
      const r = await m.guest.fs!.call("rm", [p, "1", "1"]);
      expect(r.exit, p).toBe(1);
    }
    expect((await run(m.guest, "ls /bin/sh /etc/passwd")).stdout).toContain("/bin/sh");
  });

  it("agent-trust process cannot inject FS frames: the host FIFO is root-only and the relay forwards only RPCA", async () => {
    const r = await run(
      m.guest,
      "echo 'P 1 0' > /tmp/inbash/rpcq.fifo; echo a=$?; echo 'E 1 x' > /tmp/inbash/rpcq.fifo; echo b=$?; printf 'INB2 FSRP 0000000001 0000000003\\n0\\n' > /tmp/inbash/rpcq.fifo; echo c=$?; ls /tmp/inbash/ 2>&1 | head -3",
      undefined,
      "agent",
    );
    expect(r.stdout).toMatch(/a=[1-9]/);
    expect(r.stdout).toMatch(/b=[1-9]/);
    expect(r.stdout).toMatch(/c=[1-9]/);
    // Frame types a relay forwards are numeric tags only; a forged numeric line from an
    // agent's own FIFO is attributed to its own run (covered in sec.test.ts).
    await expect(fs.stat("/tmp")).resolves.toMatchObject({ type: "dir" });
  });

  it("fs.write events carry no content", () => {
    expect(events.length).toBeGreaterThan(3);
    for (const e of events) expect(Object.keys(e).sort()).toEqual(["path", "sha256", "size"]);
  });
});
