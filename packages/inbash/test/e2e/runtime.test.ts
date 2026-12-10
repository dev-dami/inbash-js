// One real boot of the whole runtime (v86 + agent + SQLite + cron + store + net), driven through the public API.
import { rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Inbash, type Process, type Runtime, type RuntimeEvent } from "../../src/index.ts";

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
    const r = await runtime.exec("apk add curl jq sqlite");
    expect(r.exitCode).toBe(0);
  });

  it("store set/get with ttl from the host", async () => {
    const prefs = runtime.store("prefs");
    const entry = await prefs.set("theme", "dark", { ttl: 60 });
    expect(entry.expiresAt).not.toBeNull();
    expect(await prefs.get("theme")).toBe("dark");
  });

  it("guest `inbash fetch | jq` through the policy gateway", async () => {
    const r = await runtime.exec(`inbash fetch http://127.0.0.1:${port}/search | jq -c .flights`);
    expect(r.stdout.trim()).toBe(JSON.stringify(FLIGHTS.flights));
  });

  it("guest `inbash fetch` to a host outside the guest allowlist is blocked", async () => {
    const otherPort = (other.address() as AddressInfo).port;
    const r = await runtime.exec(`inbash fetch http://127.0.0.1:${otherPort}/`, { reject: false });
    expect(r.exitCode).not.toBe(0);
    expect(`${r.stdout}${r.stderr}`).toMatch(/policy|blocked|not allowed|denied/i);
    expect(otherHits).toBe(0);
  });

  it("cron job writes the store from the guest; the host reads it", async () => {
    // `@every` has a 10 s floor (JobSpec contract), so the job fires at ~10 s.
    const job = await runtime.cron.register({
      id: "flights",
      schedule: "@every 10s",
      command: `echo '{"price":412}' | inbash store set flights LOS-LHR --ttl 300`,
    });
    const flights = runtime.store("flights");
    const value = await until(() => flights.get("LOS-LHR"), 40_000, "cron to write flights/LOS-LHR");
    expect(value).toEqual({ price: 412 });
    const entry = await flights.entry("LOS-LHR");
    expect(entry?.expiresAt).not.toBeNull();
    await job.cancel("test done");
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
});
