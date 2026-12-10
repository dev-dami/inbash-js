// Real v86 + Alpine i386 + inbashd. One cold boot shared by the whole file.
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createHash, randomBytes } from "node:crypto";
import type { Json } from "../../src/core/ops.ts";
import type { GuestRpcCall, GuestRpcResult } from "../../src/kernel/guest.ts";
import { bootMachine, distImage, run, script, type Machine } from "./helpers.ts";

let m: Machine;
const report: Record<string, unknown> = {};

beforeAll(async () => {
  m = await bootMachine();
  const hs = await m.guest.handshake("cold", 120_000);
  report.coldBootMs = Math.round(m.bootMs);
  expect(hs).toMatchObject({ via: "cold", agentVersion: distImage().manifest.agentVersion, orphans: [] });
});

// Every test leaves the guest with no process groups: REAP KILLs whatever is left.
afterEach(async () => {
  await m?.guest.reap();
});

afterAll(async () => {
  await m?.driver.destroy();
  console.log("K1 measurements", JSON.stringify(report));
});

describe("kernel: exec over inbashd", () => {
  it("echo hi -> stdout 'hi\\n', exit 0", async () => {
    const r = await run(m.guest, "echo hi");
    expect(r).toMatchObject({ stdout: "hi\n", stderr: "", exitCode: 0, signal: null });
    report.echoMs = Math.round(r.ms);
  });

  it("exit 3 -> code 3", async () => {
    expect(await run(m.guest, "exit 3")).toMatchObject({ exitCode: 3, signal: null });
  });

  it("stdout and stderr arrive as separate streams", async () => {
    const r = await run(m.guest, "echo out1; echo err1 >&2; echo out2; ls /nonexistent");
    expect(r.stdout).toBe("out1\nout2\n");
    expect(r.stderr).toMatch(/^err1\n.*nonexistent/s);
    expect(r.exitCode).not.toBe(0);
  });

  it("stdin is delivered", async () => {
    expect((await run(m.guest, "tr a-z A-Z", "hello\n")).stdout).toBe("HELLO\n");
  });

  it("reports pid; SIGSTOP/SIGCONT on the process group show as State T/S in /proc", async () => {
    const h = m.guest.spawn({ id: "sleeper", command: script("sleep 300 & sleep 300") });
    const pid = await h.pid;
    expect(pid).toBeGreaterThan(1);
    // BusyBox pgrep has no -g: read pgrp (field 5) and state (field 3) from /proc/*/stat.
    // Our processes are sh/sleep, so `(comm)` has no spaces and field 5 is pgrp.
    // A stop lands when the target next runs, so poll briefly for the new state.
    const states = async (want: string): Promise<string> => {
      let got = "";
      for (let i = 0; i < 20 && got !== want; i++) {
        got = (await run(m.guest, `cat /proc/[0-9]*/stat 2>/dev/null | awk '$5 == ${pid} { print $3 }' | sort -u | tr -d '\\n'`)).stdout;
      }
      return got;
    };
    expect(await states("S")).toBe("S");
    // SIG resolves only on the agent's ACK (BusyBox kill succeeded).
    await expect(m.guest.signal("sleeper", "STOP")).resolves.toBeUndefined();
    expect(await states("T")).toBe("T");
    await expect(m.guest.signal("sleeper", "CONT")).resolves.toBeUndefined();
    expect(await states("S")).toBe("S");
    await expect(m.guest.signal("sleeper", "KILL")).resolves.toBeUndefined();
    expect(await h.exit).toEqual({ exitCode: null, signal: "KILL" });
    await expect(m.guest.signal("nosuchproc", "TERM")).rejects.toThrow(/no such process group/);
  });

  it("guest `inbash store get ns k` produces an RPC frame the host answers", async () => {
    const calls: GuestRpcCall[] = [];
    const off = m.guest.onRpc(async (call) => {
      calls.push(call);
      return call.rpc.call === "store.get" && call.rpc.key === "k" ? { ok: true, value: "v-from-host" } : { ok: false, code: "nope", message: "no" };
    });
    const r = await run(m.guest, "inbash store get ns k");
    expect(r).toMatchObject({ stdout: "v-from-host\n", exitCode: 0 });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.rpc).toEqual({ call: "store.get", ns: "ns", key: "k" });
    expect(calls[0]?.from).toMatch(/^t\d+$/);
    const bad = await run(m.guest, "inbash store get ns other");
    expect(bad).toMatchObject({ exitCode: 1, stderr: "inbash: nope: no\n" });
    const set = await run(m.guest, `inbash store set ns obj '{"a":[1,2]}' --ttl 5`);
    expect(set.exitCode).toBe(1);
    expect(calls[2]?.rpc).toEqual({ call: "store.set", ns: "ns", key: "obj", value: { a: [1, 2] }, ttl: 5 });
    off();
  });

  describe("K-RPC: large RPCs", () => {
    const sha = (s: string): string => createHash("sha256").update(s).digest("hex");
    const kv = new Map<string, Json>();
    let calls = 0;
    const store = async (call: GuestRpcCall): Promise<GuestRpcResult> => {
      calls++;
      const r = call.rpc;
      if (r.call === "store.set") return kv.set(`${r.ns}/${r.key}`, r.value), { ok: true, value: null };
      if (r.call === "store.get") return { ok: true, value: kv.get(`${r.ns}/${r.key}`) ?? null };
      return { ok: false, code: "nope", message: r.call };
    };

    it("300 KB `inbash store set` from stdin round-trips byte-exact; throughput reported", async () => {
      const off = m.guest.onRpc(store);
      const prep = await run(m.guest, "head -c 300000 /dev/urandom | base64 > /tmp/v; sha256sum < /tmp/v; stat -c %s /tmp/v");
      const [guestSha, , size] = prep.stdout.split(/\s+/);
      const set = await run(m.guest, "inbash store set ns big < /tmp/v");
      expect(set).toMatchObject({ exitCode: 0, stderr: "" });
      const value = kv.get("ns/big");
      expect(typeof value).toBe("string");
      expect(sha(`${value as string}\n`)).toBe(guestSha);
      const get = await run(m.guest, "inbash store get ns big > /tmp/w && cmp /tmp/v /tmp/w && echo same");
      expect(get).toMatchObject({ exitCode: 0, stdout: "same\n" });
      report.rpcSet300KB = { bytes: Number(size), setMs: Math.round(set.ms), kibPerSec: Math.round(Number(size) / 1024 / (set.ms / 1000)), getMs: Math.round(get.ms) };
      off();
    });

    it("two concurrent large RPCs from two guest processes both arrive intact", async () => {
      const off = m.guest.onRpc(store);
      const prep = await run(m.guest, "for f in a b; do head -c 250000 /dev/urandom | base64 > /tmp/$f; done; sha256sum /tmp/a /tmp/b");
      const shas = prep.stdout.split("\n").map((l) => l.split(" ")[0]);
      const [a, b] = await Promise.all([run(m.guest, "inbash store set ns a < /tmp/a"), run(m.guest, "inbash store set ns b < /tmp/b")]);
      expect(a.exitCode).toBe(0);
      expect(b.exitCode).toBe(0);
      expect(sha(`${kv.get("ns/a") as string}\n`)).toBe(shas[0]);
      expect(sha(`${kv.get("ns/b") as string}\n`)).toBe(shas[1]);
      off();
    });

    it("a 1 MB reply (`inbash store get`) arrives byte-exact; throughput reported", async () => {
      const off = m.guest.onRpc(store);
      const value = randomBytes(786432).toString("base64"); // 1 MiB of base64 text
      kv.set("ns/mb", value);
      const get = await run(m.guest, "inbash store get ns mb | sha256sum");
      expect(get.exitCode).toBe(0);
      expect(get.stdout.split(" ")[0]).toBe(sha(`${value}\n`));
      report.rpcGet1MB = { ms: Math.round(get.ms), kibPerSec: Math.round(1024 / (get.ms / 1000)) };
      off();
    });

    it("a 9 MiB value is rejected in the guest with an error exit; the host sees no call", async () => {
      const off = m.guest.onRpc(store);
      const before = calls;
      const r = await run(m.guest, "head -c 9437184 /dev/zero | tr '\\0' x | inbash store set ns huge");
      expect(r.exitCode).toBe(2);
      // The request is argv + value: 9437184 value bytes plus the NUL-separated fields.
      expect(r.stderr).toMatch(/^inbash: request too large \(94372\d\d > 8388608 bytes\)\n$/);
      expect(calls).toBe(before);
      off();
    });
  });

  it("put writes a file with mode", async () => {
    const data = new Uint8Array(5000).map((_, i) => i % 251);
    await m.guest.put("/app/blob.bin", data, 0o640);
    const r = await run(m.guest, "stat -c '%s %a' /app/blob.bin; md5sum < /app/blob.bin");
    const md5 = (await import("node:crypto")).createHash("md5").update(data).digest("hex");
    expect(r.stdout).toBe(`5000 640\n${md5}  -\n`);
  });

  it("baked packages: curl jq sqlite work and `apk add curl jq sqlite` exits 0 offline", async () => {
    const tools = await run(m.guest, `echo '{"a":7}' | jq .a; sqlite3 :memory: 'select 6*7'; curl --version | head -n1 | cut -d' ' -f1`);
    expect(tools).toMatchObject({ stdout: "7\n42\ncurl\n", exitCode: 0 });
    const nic = await run(m.guest, "ls /sys/class/net");
    expect(nic.stdout.trim()).toBe("lo");
    // Gateway mode attaches no virtio-net device (virtio id 0x0001); the bulk channel's
    // virtio-console (0x0003) is listed, so the bus itself is visible to this check.
    const virtio = (await run(m.guest, "cat /sys/bus/virtio/devices/*/device")).stdout.split("\n");
    expect(virtio).toContain("0x0003");
    expect(virtio).not.toContain("0x0001");
    const apk = await run(m.guest, "apk add curl jq sqlite");
    report.apkOffline = { exitCode: apk.exitCode, stdout: apk.stdout, stderr: apk.stderr };
    expect(apk.exitCode).toBe(0);
  });

  it("1 MB stdout transfer completes; throughput reported", async () => {
    const n = 1024 * 1024;
    const r = await run(m.guest, `echo start >&2; head -c ${n} /dev/zero | tr '\\0' x; echo end >&2`);
    report.stdout1MB = { ms: Math.round(r.ms), kibPerSec: Math.round(n / 1024 / (r.ms / 1000)) };
    expect(r.exitCode).toBe(0);
    expect(r.stdoutBytes).toBe(n);
    expect(r.stdout).toBe("x".repeat(n));
    expect(r.stderr).toBe("start\nend\n");
    // Serial + base64 line loop managed ~4-10 KiB/s (>120 s); the hvc0 bulk channel ~5 s.
    expect(r.ms).toBeLessThan(15_000);
  });

  it("REAP during a large stream settles it as KILL; the next RUN still gets its output", async () => {
    // Before K1-fix, REAP could kill a dd mid-payload and the host bulk parser then
    // swallowed later frames as the missing payload bytes.
    for (let round = 0; round < 3; round++) {
      const h = m.guest.spawn({ id: `flood${round}`, command: script("while :; do head -c 262144 /dev/zero | tr '\\0' y; done") });
      let got = 0;
      const seen = new Promise<void>((resolve) =>
        h.onOutput((_s, bytes) => {
          got += bytes.length;
          if (got > 100_000) resolve();
        }),
      );
      await seen;
      await m.guest.reap();
      expect(await h.exit).toEqual({ exitCode: null, signal: "KILL", reason: "reaped" });
      const r = await run(m.guest, "echo after-reap; head -c 70000 /dev/zero | tr '\\0' z");
      expect(r.exitCode).toBe(0);
      expect(r.stdout).toBe("after-reap\n" + "z".repeat(70000));
    }
  });

  it("golden save_state + restore into a fresh emulator + REAP", async () => {
    const h = m.guest.spawn({ id: "orphan", command: script("sleep 300") });
    await h.pid;
    await run(m.guest, "echo before-snapshot > /root/marker");
    const t0 = performance.now();
    const state = await m.driver.saveState();
    report.saveState = { bytes: state.byteLength, ms: Math.round(performance.now() - t0) };
    await m.driver.destroy();

    m = await bootMachine(state);
    const hs = await m.guest.handshake("restored", 30_000);
    report.restoreMs = Math.round(m.bootMs);
    expect(hs.via).toBe("restored");
    expect(hs.orphans).toContain("orphan");
    await m.guest.reap();
    const after = await m.guest.handshake("restored", 10_000);
    expect(after.orphans).toEqual([]);
    const r = await run(m.guest, "cat /root/marker; pgrep -f 'sleep 300' | wc -l");
    expect(r.stdout).toBe("before-snapshot\n0\n");
    expect(m.guest.stats().running).toBe(0);
  });
});
