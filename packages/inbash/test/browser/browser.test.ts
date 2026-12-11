// The built package in real Chromium: v86 in a Worker, OPFS SQLite, image from a URL, persistence across a reload.
import { createHash } from "node:crypto";
import { chromium, type Browser, type BrowserContext, type ConsoleMessage, type Page } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startServer, type TestServer } from "./server.ts";

interface BootReport {
  readonly bootMs: number;
  readonly restoreMs: number | null;
  readonly phases: readonly string[];
  readonly maxBytesFetched: number;
  readonly bytesTotal: number | null;
  readonly phase: string;
  readonly status: string;
}

type Harness = {
  boot(scope?: string, storage?: "persistent" | "memory", tabs?: "leader"): Promise<BootReport>;
  role(): Promise<string>;
  opfsRoot(): Promise<string[]>;
  historySeqs(): Promise<number[]>;
  exec(cmd: string): Promise<{ stdout: string; stderr: string; exitCode: number | null }>;
  storeSet(name: string, key: string, value: unknown): Promise<void>;
  storeGet(name: string, key: string): Promise<unknown>;
  shutdown(): Promise<void>;
  detail(): unknown;
  imageCache(): Promise<string[]>;
};

let server: TestServer;
let browser: Browser;
let context: BrowserContext;
let page: Page;
const errors: string[] = [];
const logs: string[] = [];

const h = <R>(fn: (harness: Harness, arg: never) => Promise<R>, arg?: unknown, on: Page = page): Promise<R> =>
  on.evaluate(
    ([src, a]) => {
      const f = new Function(`return (${src})`)() as (harness: unknown, arg: unknown) => Promise<unknown>;
      return f((globalThis as unknown as { harness: unknown }).harness, a);
    },
    [fn.toString(), arg] as const,
  ) as Promise<R>;

async function openPage(on: Page = page): Promise<void> {
  await on.waitForFunction(() => "harness" in globalThis, undefined, { timeout: 30_000 });
}

beforeAll(async () => {
  server = await startServer();
  browser = await chromium.launch({ headless: true });
  context = await browser.newContext();
  page = await context.newPage();
  const onConsole = (msg: ConsoleMessage): void => {
    const line = `[${msg.type()}] ${msg.text()}`;
    logs.push(line);
    if (msg.type() === "error") errors.push(line);
  };
  page.on("console", onConsole);
  page.on("pageerror", (e) => errors.push(`[pageerror] ${e.message}`));
  page.on("worker", (w) => {
    w.on("console", onConsole);
  });
  await page.goto(server.url);
  await openPage();
});

afterAll(async () => {
  await page?.evaluate(() => (globalThis as unknown as { harness?: Harness }).harness?.shutdown()).catch(() => undefined);
  await browser?.close();
  await server?.close();
  if (logs.length > 0) console.log(`browser console (${logs.length} lines):\n${logs.slice(-40).join("\n")}`);
});

describe("browser: built package in Chromium", () => {
  const bootMs: number[] = [];
  let firstSeqs: number[] = [];

  it("first boot: image fetched over HTTP, machine ready", async () => {
    const r = await h((x) => x.boot());
    bootMs.push(r.bootMs);
    console.log(`first boot ${r.bootMs} ms, phases ${r.phases.join(">")}, fetched ${r.maxBytesFetched}/${r.bytesTotal}`);
    expect(r.status).toBe("running");
    expect(r.phase).toBe("ready");
    expect(r.phases).toContain("fetching-image");
    expect(r.maxBytesFetched).toBeGreaterThan(0);
    expect(server.hits.get("/image/vmlinuz")).toBe(1);
    expect(server.hits.get("/image/initrd.gz")).toBe(1);
    expect(server.hits.get("/v86.worker.js")).toBe(1);
    expect(server.hits.get("/db.worker.js")).toBe(1);
  });

  it('exec("echo hi")', async () => {
    const r = await h((x) => x.exec("echo hi"));
    expect(r.exitCode).toBe(0);
    expect(r.stdout.trim()).toBe("hi");
  });

  it("1 MiB `inbash store get` through the worker driver (port 1), byte-exact", async () => {
    const value = "0123456789abcdef".repeat(65536);
    await h((x, v: string) => x.storeSet("br", "mb", v), value);
    // Warm-up, as in test/kernel/bridge.test.ts: the first RPC is cold for v86's JIT.
    await h((x) => x.exec("inbash store get br mb > /dev/null"));
    const t0 = performance.now();
    const r = await h((x) => x.exec("time inbash store get br mb > /tmp/mb; md5sum < /tmp/mb; rm /tmp/mb"));
    const runMs = Math.round(performance.now() - t0);
    const t = /real\s+(\d+)m ([\d.]+)s/.exec(r.stderr);
    const guestMs = t ? Math.round((Number(t[1]) * 60 + Number(t[2])) * 1000) : null;
    console.log(`browser 1 MiB store get: guest ${guestMs} ms, exec round trip ${runMs} ms`);
    expect(r.exitCode).toBe(0);
    expect(r.stdout.split(" ")[0]).toBe(createHash("md5").update(`${value}\n`).digest("hex"));
    expect(guestMs).not.toBeNull();
  });

  it('exec("apk add curl jq sqlite") exits 0', async () => {
    const r = await h((x) => x.exec("apk add curl jq sqlite"));
    expect({ exitCode: r.exitCode, stderr: r.exitCode === 0 ? "" : r.stderr }).toEqual({ exitCode: 0, stderr: "" });
  });

  it("store set, shutdown, reload, boot again from the OPFS image cache and session snapshot, get", async () => {
    await h((x) => x.storeSet("flights", "k", { v: 1 }));
    expect((await h((x) => x.exec("echo b2b-session > /root/session.txt && sync"))).exitCode).toBe(0);
    expect(await h((x) => x.storeGet("flights", "k"))).toEqual({ v: 1 });
    firstSeqs = await h((x) => x.historySeqs());
    expect(firstSeqs.length).toBeGreaterThan(0);
    await h((x) => x.shutdown());
    const cache = await h((x) => x.imageCache());
    expect(cache.length).toBeGreaterThanOrEqual(2);

    await page.reload();
    await openPage();
    const r = await h((x) => x.boot());
    bootMs.push(r.bootMs);
    console.log(`second boot ${r.bootMs} ms, phases ${r.phases.join(">")}, fetched ${r.maxBytesFetched}/${r.bytesTotal}`);
    expect(r.phase).toBe("ready");
    expect(r.maxBytesFetched).toBeGreaterThan(0);
    // Served from the OPFS image cache: kernel and initrd are not fetched again.
    expect(server.hits.get("/image/vmlinuz")).toBe(1);
    expect(server.hits.get("/image/initrd.gz")).toBe(1);
    expect(await h((x) => x.storeGet("flights", "k"))).toEqual({ v: 1 });
    // Restored from the OPFS session snapshot written at shutdown: the guest file is back.
    expect(r.phases).toContain("restoring");
    expect(r.phases).not.toContain("booting");
    expect(r.restoreMs).not.toBeNull();
    expect((await h((x) => x.exec("cat /root/session.txt"))).stdout.trim()).toBe("b2b-session");
    // stdout, not console.log: the reporter drops console output of passing tests.
    process.stdout.write(`[snapshot] bootMs: first=${bootMs[0]} second=${bootMs[1]}; browser restoreMs=${r.restoreMs}\n`);
  });

  it("reload: event seq continues above the previous session, history spans both", async () => {
    await h((x) => x.exec("true"));
    const seqs = await h((x) => x.historySeqs());
    const prevMax = Math.max(...firstSeqs);
    const newer = seqs.filter((s) => s > prevMax);
    expect(newer.length).toBeGreaterThan(0);
    expect(seqs.filter((s) => s <= prevMax).length).toBeGreaterThan(0);
    expect(seqs).toEqual([...new Set(seqs)].sort((a, b) => a - b));
  });

  it("second tab on the same scope: boot rejects readably, first tab keeps working", async () => {
    const other = await context.newPage();
    try {
      await other.goto(server.url);
      await openPage(other);
      const message = await h((x) => x.boot().then(() => "booted", (e: unknown) => String((e as Error).message ?? e)), undefined, other);
      expect(message).toMatch(/scope default is open in another tab/);
    } finally {
      await other.close();
    }
    const r = await h((x) => x.exec("echo still"));
    expect(r.stdout.trim()).toBe("still");
    expect(await h((x) => x.storeGet("flights", "k"))).toEqual({ v: 1 });
  });

  it('storage "memory": exec and store work, no OPFS scope directory is created', async () => {
    // A fresh context has its own, empty OPFS.
    const ctx = await browser.newContext();
    const mem = await ctx.newPage();
    mem.on("pageerror", (e) => errors.push(`[pageerror] ${e.message}`));
    try {
      await mem.goto(server.url);
      await openPage(mem);
      expect(await h((x) => x.opfsRoot(), undefined, mem)).toEqual([]);
      const r = await h((x) => x.boot("mem", "memory"), undefined, mem);
      expect(r.phase).toBe("ready");
      const echo = await h((x) => x.exec("echo hi"), undefined, mem);
      expect(echo.exitCode).toBe(0);
      expect(echo.stdout.trim()).toBe("hi");
      await h((x) => x.storeSet("flights", "k", { v: 2 }), undefined, mem);
      expect(await h((x) => x.storeGet("flights", "k"), undefined, mem)).toEqual({ v: 2 });
      const root = await h((x) => x.opfsRoot(), undefined, mem);
      expect(root.filter((n) => n.startsWith(".inbash"))).toEqual([]);
      await h((x) => x.shutdown(), undefined, mem);
    } finally {
      await ctx.close();
    }
  });

  it('tabs: "leader": a follower runs exec and store through the leader, then is promoted when it closes', async () => {
    const ctx = await browser.newContext();
    const pa = await ctx.newPage();
    const pb = await ctx.newPage();
    for (const p of [pa, pb]) p.on("pageerror", (e) => errors.push(`[pageerror] ${e.message}`));
    try {
      await pa.goto(server.url);
      await openPage(pa);
      await pb.goto(server.url);
      await openPage(pb);
      await h((x) => x.boot("lead", "persistent", "leader"), undefined, pa);
      await h((x) => x.boot("lead", "persistent", "leader"), undefined, pb);
      expect([await h(async (x) => x.role(), undefined, pa), await h(async (x) => x.role(), undefined, pb)]).toEqual(["leader", "follower"]);
      const echo = await h((x) => x.exec("echo hi"), undefined, pb);
      expect(echo.stdout.trim()).toBe("hi");
      await h((x) => x.storeSet("flights", "k", { v: 3 }), undefined, pb);
      expect(await h((x) => x.storeGet("flights", "k"), undefined, pb)).toEqual({ v: 3 });
      await h((x) => x.shutdown(), undefined, pa);
      await pa.close();
      const deadline = Date.now() + 120_000;
      while ((await h(async (x) => x.role(), undefined, pb)) !== "leader") {
        if (Date.now() > deadline) throw new Error("follower was not promoted");
        await new Promise((r) => setTimeout(r, 500));
      }
      expect(await h((x) => x.storeGet("flights", "k"), undefined, pb)).toEqual({ v: 3 });
      await h((x) => x.shutdown(), undefined, pb);
    } finally {
      await ctx.close();
    }
  }, 240_000);

  it("no console errors in the page or its workers", () => {
    expect(errors).toEqual([]);
  });
});
