// One real boot of the whole runtime (v86 + agent + SQLite + cron + store + net), driven through the public API.
import { rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Inbash, type OpEnvelope, type Process, type Runtime, type RuntimeEvent } from "../../src/index.ts";

// Own snapshot scope: the default one would leave a golden in ~/.cache/inbash/snapshots/default.
const scope = `test-e2e-${process.pid}-${Date.now()}`;
let runtime: Runtime;
let server: Server;
let port = 0;
let other: Server;
let otherHits = 0;

const FLIGHTS = { flights: [{ id: "BA75", price: 412 }], meta: { page: 1 } };

async function until<T>(probe: () => Promise<T | undefined> | T | undefined, ms: number, what: string): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await probe();
    if (v !== undefined) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 200));
  }
}

/** Every op.rejected in the persisted log. */
async function rejections(): Promise<{ envelope: OpEnvelope; error: { code: string; message: string } }[]> {
  const all: readonly RuntimeEvent[] = await runtime.events.history({ after: 0, limit: 1_000_000 });
  return all.flatMap((e) => (e.type === "op.rejected" ? [e.data as { envelope: OpEnvelope; error: { code: string; message: string } }] : []));
}

beforeAll(async () => {
  server = createServer((req, res) => {
    if (req.url === "/search") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(FLIGHTS));
    } else {
      res.writeHead(404).end();
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as AddressInfo).port;
  other = createServer((_req, res) => {
    otherHits++;
    res.writeHead(200).end("nope");
  });
  await new Promise<void>((resolve) => other.listen(0, "127.0.0.1", resolve));
  runtime = await Inbash.boot({
    storage: "memory",
    scope,
    memory: 128 * 1024 * 1024,
    net: { allow: [], guest: [`127.0.0.1:${port}`] },
  });
});

afterAll(async () => {
  await runtime?.shutdown();
  await runtime?.shutdown(); // idempotent
  await new Promise<void>((resolve) => server?.close(() => resolve()));
  await new Promise<void>((resolve) => other?.close(() => resolve()));
  await rm(join(homedir(), ".cache", "inbash", "snapshots", scope), { recursive: true, force: true });
});

describe("e2e: one real runtime", () => {
  it("boots: machine running, phase ready", () => {
    const m = runtime.machine.inspect();
    expect(m.status).toBe("running");
    expect(m.detail.phase).toBe("ready");
    expect(runtime.role).toBe("leader");
  });

  it('exec("apk add curl jq sqlite") exits 0', async () => {
    const r = await runtime.exec("apk add curl jq sqlite", { trust: "app" });
    expect(r.exitCode).toBe(0);
  });

  it("store set/get with ttl from the host", async () => {
    const prefs = runtime.store("prefs");
    const entry = await prefs.set("theme", "dark", { ttl: 60 });
    expect(entry.expiresAt).not.toBeNull();
    expect(await prefs.get("theme")).toBe("dark");
  });

  it("guest `inbash fetch | jq` through the policy gateway", async () => {
    const r = await runtime.exec(`inbash fetch http://127.0.0.1:${port}/search | jq -c .flights`, { grants: { net: [`http://127.0.0.1:${port}`] } });
    expect(r.stdout.trim()).toBe(JSON.stringify(FLIGHTS.flights));
  });

  it("guest `inbash fetch` to a host outside the guest allowlist is blocked (app: the gateway decides)", async () => {
    const otherPort = (other.address() as AddressInfo).port;
    const r = await runtime.exec(`inbash fetch http://127.0.0.1:${otherPort}/`, { reject: false, trust: "app" });
    expect(r.exitCode).not.toBe(0);
    expect(`${r.stdout}${r.stderr}`).toMatch(/policy|blocked|not allowed|denied/i);
    expect(otherHits).toBe(0);
  });

  it("cron job writes the store from the guest; the host reads it (fire runs as agent with the job's grants)", async () => {
    // `@every` has a 10 s floor (JobSpec contract), so the job fires at ~10 s.
    const job = await runtime.cron.register({
      id: "flights",
      schedule: "@every 10s",
      command: `printf '{"uid":%s}' "$(id -u)" | inbash store set flights uid; inbash store set secrets x 1 2>/dev/null; echo '{"price":412}' | inbash store set flights LOS-LHR --ttl 300`,
      grants: { store: ["flights"] },
    });
    const flights = runtime.store("flights");
    const value = await until(() => flights.get("LOS-LHR"), 40_000, "cron to write flights/LOS-LHR");
    expect(value).toEqual({ price: 412 });
    const entry = await flights.entry("LOS-LHR");
    expect(entry?.expiresAt).not.toBeNull();
    const uid = (await flights.get("uid")) as { uid: number };
    expect(uid.uid).not.toBe(0);
    expect(await runtime.store("secrets").get("x")).toBeUndefined();
    const denied = (await rejections()).find((e) => e.envelope.op.op === "store.set" && (e.envelope.op as { ns?: string }).ns === "secrets");
    expect(denied?.envelope).toMatchObject({ trust: "agent", grants: { store: ["flights"] } });
    expect(denied?.error.code).toBe("denied");
    await job.cancel("test done");
  });

  it("SEC-b: exec runs as an agent (uid != 0) by default; trust app runs as root", async () => {
    expect((await runtime.exec("id -u")).stdout.trim()).not.toBe("0");
    expect((await runtime.exec("id -u", { trust: "app" })).stdout.trim()).toBe("0");
  });

  it("SEC-b: guest store outside grants is denied (exit 1 + op.rejected); a granted namespace works", async () => {
    const p = runtime.exec("inbash store set secrets k 1", { reject: false, grants: { store: ["flights"] } });
    const r = await p;
    expect(r.exitCode).toBe(1);
    expect(r.stderr).toMatch(/^inbash: denied: store namespace "secrets" is not granted/m);
    const ev = (await rejections()).find((e) => e.envelope.origin === `guest:${p.id}`);
    expect(ev?.envelope).toMatchObject({ trust: "agent", grants: { store: ["flights"] }, op: { op: "store.set", ns: "secrets" } });
    expect(ev?.error.code).toBe("denied");
    expect(await runtime.store("secrets").get("k")).toBeUndefined();
    const ok = await runtime.exec("inbash store set flights granted 1 && inbash store get flights granted", { grants: { store: ["flights"] } });
    expect(ok.stdout.trim()).toBe("1");
    // No grants at all: even a read is denied.
    const none = await runtime.exec("inbash store get flights granted", { reject: false });
    expect(none.exitCode).toBe(1);
    expect(none.stderr).toMatch(/inbash: denied:/);
  });

  it("SEC-b: guest net to an allowlisted origin outside grants is denied", async () => {
    const before = (await rejections()).length;
    const r = await runtime.exec(`inbash fetch http://127.0.0.1:${port}/search`, { reject: false, grants: { net: ["https://example.com"] } });
    expect(r.exitCode).toBe(1);
    expect(r.stderr).toMatch(new RegExp(`inbash: denied: net origin http://127.0.0.1:${port} is not granted`));
    const after = await rejections();
    expect(after.length).toBe(before + 1);
    expect(after.at(-1)!.envelope.op).toEqual({ op: "net.fetch", spec: { url: `http://127.0.0.1:${port}/search` } });
  });

  it("SEC-b: the per-run guest RPC rate limit trips", async () => {
    const r = await runtime.exec("for i in 1 2 3 4 5 6 7 8; do inbash store set flights r$i 1 || echo LIMITED; done", {
      reject: false,
      grants: { store: ["flights"], rate: 1 },
    });
    expect(r.stdout).toContain("LIMITED");
    expect(r.stderr).toMatch(/inbash: rate-limited: guest RPC rate limit exceeded \(1\/s\)/);
    expect((await rejections()).some((e) => e.error.code === "rate-limited")).toBe(true);
  });

  it("SEC-b: the guest CLI has no control verb: unknown verbs are a usage error and dispatch nothing", async () => {
    const seq = runtime.events.seq();
    for (const trust of ["agent", "app"] as const) {
      const r = await runtime.exec("inbash control cancel machine:main", { reject: false, trust });
      expect(r.exitCode).toBe(2);
      expect(r.stderr).toMatch(/usage/i);
    }
    const since = await runtime.events.history({ after: seq, limit: 100_000 });
    expect(since.some((e) => e.type === "op.dispatched" && e.data.envelope.op.op === "control")).toBe(false);
    expect(runtime.machine.inspect().status).toBe("running");
  });

  it("writeFile -> fs.write event (no content), app cat reads it, agent cannot read a 0600 root file", async () => {
    const secret = "top-secret-content-9f3a";
    const w = await runtime.fs.writeFile("/tmp/fs-e2e/secret.txt", secret, { mkdirp: true, mode: 0o600 });
    expect(w.size).toBe(secret.length);
    const ev = await until(async () => {
      const all = await runtime.events.history({ after: 0, limit: 1_000_000 });
      return all.find((e) => e.type === "fs.write");
    }, 5_000, "fs.write event");
    expect(ev.data).toEqual({ path: "/tmp/fs-e2e/secret.txt", size: secret.length, sha256: w.sha256 });
    expect(JSON.stringify(ev)).not.toContain(secret);
    expect((await runtime.exec("cat /tmp/fs-e2e/secret.txt", { trust: "app" })).stdout).toBe(secret);
    const agent = await runtime.exec("cat /tmp/fs-e2e/secret.txt", { reject: false });
    expect(agent.exitCode).not.toBe(0);
    expect(agent.stdout).not.toContain(secret);
  });

  it("stat null, rename, rm, list, readFile utf8", async () => {
    expect(await runtime.fs.stat("/tmp/fs-e2e/none")).toBeNull();
    await runtime.fs.rename("/tmp/fs-e2e/secret.txt", "/tmp/fs-e2e/moved.txt");
    expect((await runtime.fs.list("/tmp/fs-e2e")).map((e) => e.path)).toEqual(["/tmp/fs-e2e/moved.txt"]);
    expect(await runtime.fs.readFile("/tmp/fs-e2e/moved.txt", { encoding: "utf8" })).toBe("top-secret-content-9f3a");
    await runtime.fs.rm("/tmp/fs-e2e", { recursive: true });
    expect(await runtime.fs.stat("/tmp/fs-e2e")).toBeNull();
  });

  it("machine pause queues exec; resume completes it", async () => {
    await runtime.machine.pause();
    expect(runtime.machine.inspect().detail.phase).toBe("halted");
    const p: Process = runtime.exec("echo queued");
    await new Promise((r) => setTimeout(r, 1_000));
    expect(["idle", "running"]).toContain(p.inspect().status);
    expect(p.inspect().detail.pid ?? null).toBeNull();
    // Guest stats are not reachable through the public API; a halted guest also emits no runtime events.
    const seq = runtime.events.seq();
    await new Promise((r) => setTimeout(r, 1_000));
    expect(p.inspect().detail.pid ?? null).toBeNull();
    expect(runtime.events.seq()).toBe(seq);
    await runtime.machine.resume();
    const r = await p;
    expect(r.stdout).toBe("queued\n");
    expect(runtime.machine.inspect().detail.phase).toBe("ready");
  });

  it("event stream: op.dispatched for exec, cron.register, store.set, net.fetch; seq gap-free", async () => {
    const all: readonly RuntimeEvent[] = await runtime.events.history({ after: 0, limit: 1_000_000 });
    expect(all.length).toBeGreaterThan(0);
    all.forEach((e, i) => expect(e.seq).toBe(i + 1));
    const ops = new Set(all.flatMap((e) => (e.type === "op.dispatched" ? [e.data.envelope.op.op] : [])));
    for (const op of ["exec", "cron.register", "store.set", "net.fetch"]) expect(ops).toContain(op);
    const guestFetch = all.find((e) => e.type === "op.dispatched" && e.data.envelope.op.op === "net.fetch");
    expect(guestFetch?.type === "op.dispatched" && guestFetch.data.envelope.origin.startsWith("guest:")).toBe(true);
    // The in-memory ring agrees with the persisted log at its tail.
    const tail = runtime.events.tail(10);
    expect(tail.at(-1)?.seq).toBe(runtime.events.seq());
  });

  it("shutdown cancels a running `sleep 100`", async () => {
    const p = runtime.exec("sleep 100", { reject: false });
    await until(() => p.inspect().detail.pid ?? undefined, 20_000, "sleep to spawn");
    const t0 = Date.now();
    await runtime.shutdown();
    expect(Date.now() - t0).toBeLessThan(15_000);
    expect(p.inspect().status).toBe("cancelled");
    expect(runtime.machine.inspect().status).toBe("cancelled");
    expect(runtime.machine.inspect().detail.phase).toBe("down");
  });

  it("exec after shutdown rejects promptly", async () => {
    const t0 = Date.now();
    const p = runtime.exec("true");
    await expect(p).rejects.toThrow();
    expect(p.inspect().status).toBe("failed");
    expect(Date.now() - t0).toBeLessThan(2_000);
  });

  it("fs after shutdown rejects with machine-down", async () => {
    await expect(runtime.fs.stat("/tmp")).rejects.toMatchObject({ code: "machine-down" });
  });
});
