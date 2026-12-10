// BR: the port-1 guest bridge on real v86 (generic port /dev/vport0p1, INB2 frames).
// Limits are asserted on the CLI's wall time inside the guest (busybox `time`), after a
// warm-up RPC: the first calls are cold for v86's JIT, and the host-side spawn of a run
// (~0.5-0.9 s on a loaded 4-core host) is not the bridge. run() ms is reported too.
// BR_REPORT=<file> writes the measurements as JSON.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createHash, randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import type { Json } from "../../src/core/ops.ts";
import type { GuestRpcCall, GuestRpcResult } from "../../src/kernel/guest.ts";
import type { BulkStats } from "../../src/kernel/v86-driver.ts";
import { bootMachine, run, script, type Machine } from "./helpers.ts";

let m: Machine;
const report: Record<string, unknown> = {};
const md5 = (b: Uint8Array | string): string => createHash("md5").update(b).digest("hex");
const R = "/tmp/inbash/rpc";
const stats = (): BulkStats => (m.driver as unknown as { bulkStats: () => BulkStats }).bulkStats();

beforeAll(async () => {
  m = await bootMachine();
  await m.guest.handshake("cold", 120_000);
});

afterAll(async () => {
  report.bulkStats = m ? stats() : null;
  if (process.env.BR_REPORT) writeFileSync(process.env.BR_REPORT, JSON.stringify(report, null, 1));
  await m?.driver.destroy();
});

/** A host->guest INB2 frame the agent's reader stores as $R/<tag>.res (no CLI waits on it). */
const frame = (tag: number, payload: Uint8Array): Uint8Array =>
  new Uint8Array(Buffer.concat([Buffer.from(`INB2 RAWX ${String(tag).padStart(10)} ${String(payload.length).padStart(10)}\n`), payload]));

/**
 * Guest process that waits for each tag's .res and prints `<md5> <size>` per tag. The
 * reader writes .res in place and then wakes `$R/<tag>.w`, so every tag's wake FIFO is
 * a symlink to one FIFO held open before "ready" (a wake with no holder is dropped).
 */
const awaitRes = async (tags: number[]): Promise<{ out: () => string; exit: Promise<unknown> }> => {
  const fifo = `${R}/aw${tags[0]}`;
  const links = tags.map((t) => `ln -sf ${fifo} ${R}/${t}.w`).join("; ");
  const sums = tags.map((t) => `f=${R}/${t}.res; echo $(md5sum < $f | cut -d' ' -f1) $(stat -c %s $f); rm $f ${R}/${t}.w`).join("; ");
  const h = m.guest.spawn({
    id: `res${tags.join("x")}`,
    command: script(`mkfifo ${fifo}; exec 9<>${fifo}; ${links}; echo ready; for t in ${tags.join(" ")}; do read -r _ <&9; done; ${sums}; rm ${fifo}`),
  });
  await h.pid;
  let s = "";
  let ready = (): void => {};
  const isReady = new Promise<void>((r) => (ready = r));
  h.onOutput((_st, b) => {
    s += Buffer.from(b).toString();
    if (s.startsWith("ready\n")) ready();
  });
  await isReady;
  return { out: () => s.slice("ready\n".length), exit: h.exit };
};

/** `time <cmd>` in the guest: busybox prints "real\t0m 0.77s" on stderr. */
const guestMs = (stderr: string): number => {
  const t = /real\s+(\d+)m ([\d.]+)s/.exec(stderr);
  if (!t) throw new Error(`no time output in ${JSON.stringify(stderr)}`);
  return Math.round((Number(t[1]) * 60 + Number(t[2])) * 1000);
};

/** Collect raw guest->host port-1 bytes until `n` have arrived. */
const collect = (n: number): { done: Promise<{ bytes: Buffer; ms: number }> } => {
  const parts: Buffer[] = [];
  let got = 0;
  const t0 = performance.now();
  let off = (): void => {};
  const done = new Promise<{ bytes: Buffer; ms: number }>((resolve) => {
    off = m.driver.onBulk((b) => {
      parts.push(Buffer.from(b));
      got += b.length;
      if (got >= n) {
        off();
        resolve({ bytes: Buffer.concat(parts), ms: performance.now() - t0 });
      }
    }, 1);
  });
  return { done };
};

/** INB2 frames in a guest->host byte stream: [header, payload] pairs, checked contiguous. */
const splitFrames = (b: Buffer): { head: string; payload: Buffer }[] => {
  const out: { head: string; payload: Buffer }[] = [];
  let at = 0;
  while (at < b.length) {
    const head = b.subarray(at, at + 32).toString("latin1");
    const mm = /^INB2 (\w{4}) +(\d+) +(\d+)\n$/.exec(head);
    if (!mm) throw new Error(`no INB2 header at ${at}: ${JSON.stringify(head)}`);
    const len = Number(mm[3]);
    out.push({ head, payload: b.subarray(at + 32, at + 32 + len) });
    at += 32 + len;
  }
  return out;
};

describe("BR: guest bridge on port 1", () => {
  const kv = new Map<string, Json>();
  const store = async (call: GuestRpcCall): Promise<GuestRpcResult> => {
    const r = call.rpc;
    if (r.call === "store.set") return kv.set(`${r.ns}/${r.key}`, r.value), { ok: true, value: null };
    if (r.call === "store.get") return { ok: true, value: kv.get(`${r.ns}/${r.key}`) ?? null };
    return { ok: false, code: "nope", message: r.call };
  };

  it("port 1 is a generic port held by the agent", async () => {
    // One opener per generic port: user processes cannot open it while inbashd holds it.
    const r = await run(m.guest, "[ -c /dev/vport0p1 ] && echo vport; (exec 7>/dev/vport0p1) 2>/dev/null && echo opened || echo busy");
    expect(r.stdout).toBe("vport\nbusy\n");
    expect(stats()).toMatchObject({ hooked: true, port1Generic: true });
    // Warm-up: the CLI, agent and host paths run once before anything is timed.
    const off = m.guest.onRpc(store);
    kv.set("ns/w", "warm");
    for (let i = 0; i < 2; i++) expect((await run(m.guest, "inbash store get ns w")).stdout).toBe("warm\n");
    off();
  });

  it("1 MiB `inbash store get` < 1 s, byte-exact", async () => {
    const off = m.guest.onRpc(store);
    const value = randomBytes(786432).toString("base64");
    kv.set("ns/mb", value);
    const r = await run(m.guest, "time inbash store get ns mb > /tmp/mb; md5sum < /tmp/mb; rm /tmp/mb");
    off();
    expect(r.exitCode).toBe(0);
    expect(r.stdout.split(" ")[0]).toBe(md5(`${value}\n`));
    const ms = guestMs(r.stderr);
    report.storeGet1MiB = { guestMs: ms, runMs: Math.round(r.ms) };
    expect(ms).toBeLessThan(1000);
  });

  it("300 KB `inbash store set` < 0.7 s, byte-exact", async () => {
    const off = m.guest.onRpc(store);
    const prep = await run(m.guest, "head -c 225000 /dev/urandom | base64 -w0 > /tmp/v; md5sum < /tmp/v");
    const r = await run(m.guest, "time inbash store set ns kb300 < /tmp/v");
    off();
    expect(r.exitCode).toBe(0);
    expect(r.stderr).toMatch(/^real/);
    expect((kv.get("ns/kb300") as string).length).toBe(300000);
    expect(md5(kv.get("ns/kb300") as string)).toBe(prep.stdout.split(" ")[0]);
    const ms = guestMs(r.stderr);
    report.storeSet300KB = { guestMs: ms, runMs: Math.round(r.ms) };
    expect(ms).toBeLessThan(700);
  });

  it("raw 1 MiB host->guest on port 1 < 1 s, md5 equal", async () => {
    const data = randomBytes(1024 * 1024);
    const w = await awaitRes([4101]);
    const t0 = performance.now();
    await m.driver.bulkWrite(1, frame(4101, data));
    const writeMs = performance.now() - t0;
    await w.exit;
    const ms = performance.now() - t0;
    expect(w.out()).toBe(`${md5(data)} ${data.length}\n`);
    report.raw1MiBHostToGuest = { writeMs: Math.round(writeMs), withGuestMd5Ms: Math.round(ms) };
    expect(writeMs).toBeLessThan(1000);
  });

  it("raw 1 MiB guest->host on port 1 < 1 s, md5 equal", async () => {
    const n = 1024 * 1024;
    const prep = await run(m.guest, `head -c ${n} /dev/urandom > ${R}/4102.q; md5sum < ${R}/4102.q`);
    const c = collect(32 + n);
    const go = await run(m.guest, `echo 4102 ${n} 1<>/tmp/inbash/rpcq.fifo`);
    expect(go.exitCode).toBe(0);
    const { bytes, ms } = await c.done;
    const [f] = splitFrames(bytes);
    expect(f?.head).toBe(`INB2 RPCQ ${"4102".padStart(10)} ${String(n).padStart(10)}\n`);
    expect(md5(f!.payload)).toBe(prep.stdout.split(" ")[0]);
    report.raw1MiBGuestToHostMs = Math.round(ms);
    expect(ms).toBeLessThan(1000);
    await run(m.guest, `rm -f ${R}/4102.*`);
  });

  it("16 MiB burst host->guest in 8 MiB frames + a trailing small frame: none dropped or cut", async () => {
    // dd iflag=count_bytes must stop exactly at each frame's length, or the next header is eaten.
    const a = randomBytes(8 * 1024 * 1024);
    const b = randomBytes(8 * 1024 * 1024);
    const c = randomBytes(1000);
    const w = await awaitRes([4201, 4202, 4203]);
    const t0 = performance.now();
    await Promise.all([m.driver.bulkWrite(1, frame(4201, a)), m.driver.bulkWrite(1, frame(4202, b)), m.driver.bulkWrite(1, frame(4203, c))]);
    await w.exit;
    report.burst16MiBHostToGuestMs = Math.round(performance.now() - t0);
    expect(w.out()).toBe(`${md5(a)} ${a.length}\n${md5(b)} ${b.length}\n${md5(c)} ${c.length}\n`);
  });

  it("16 MiB burst guest->host in two 8 MiB frames: both intact and contiguous", async () => {
    const n = 8 * 1024 * 1024;
    const prep = await run(m.guest, `head -c ${n} /dev/urandom > ${R}/4301.q; head -c ${n} /dev/urandom > ${R}/4302.q; md5sum ${R}/4301.q ${R}/4302.q`);
    const sums = prep.stdout.split("\n").map((l) => l.split(" ")[0]);
    const col = collect(2 * (32 + n));
    await run(m.guest, `echo 4301 ${n} 1<>/tmp/inbash/rpcq.fifo; echo 4302 ${n} 1<>/tmp/inbash/rpcq.fifo`);
    const { bytes, ms } = await col.done;
    report.burst16MiBGuestToHostMs = Math.round(ms);
    const frames = splitFrames(bytes);
    expect(frames.map((f) => [f.head.slice(10, 21).trim(), f.payload.length, md5(f.payload)])).toEqual([
      ["4301", n, sums[0]],
      ["4302", n, sums[1]],
    ]);
    await run(m.guest, `rm -f ${R}/43*`);
  });

  it("two concurrent large RPCs (1 MiB get + 300 KB set) both arrive intact", async () => {
    const off = m.guest.onRpc(store);
    const value = randomBytes(786432).toString("base64");
    kv.set("ns/cg", value);
    const prep = await run(m.guest, "head -c 225000 /dev/urandom | base64 -w0 > /tmp/cs; md5sum < /tmp/cs");
    const [g, s] = await Promise.all([run(m.guest, "inbash store get ns cg | md5sum"), run(m.guest, "inbash store set ns cs < /tmp/cs")]);
    off();
    expect(g.exitCode).toBe(0);
    expect(g.stdout.split(" ")[0]).toBe(md5(`${value}\n`));
    expect(s).toMatchObject({ exitCode: 0, stderr: "" });
    expect(md5(kv.get("ns/cs") as string)).toBe(prep.stdout.split(" ")[0]);
    report.concurrentMs = { get: Math.round(g.ms), set: Math.round(s.ms) };
  });

  it("the notify hook paced bulkWrite", () => {
    const s = stats();
    expect(s.hooked).toBe(true);
    expect(s.kicks).toBeGreaterThan(0);
  });
});
