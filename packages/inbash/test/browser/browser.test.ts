// The built package in real Chromium: v86 in a Worker, OPFS SQLite, image from a URL, persistence across a reload.
import { chromium, type Browser, type ConsoleMessage, type Page } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startServer, type TestServer } from "./server.ts";

interface BootReport {
  readonly bootMs: number;
  readonly phases: readonly string[];
  readonly maxBytesFetched: number;
  readonly bytesTotal: number | null;
  readonly phase: string;
  readonly status: string;
}

type Harness = {
  boot(): Promise<BootReport>;
  exec(cmd: string): Promise<{ stdout: string; stderr: string; exitCode: number | null }>;
  storeSet(name: string, key: string, value: unknown): Promise<void>;
  storeGet(name: string, key: string): Promise<unknown>;
  shutdown(): Promise<void>;
  detail(): unknown;
  imageCache(): Promise<string[]>;
};

let server: TestServer;
let browser: Browser;
let page: Page;
const errors: string[] = [];
const logs: string[] = [];

const h = <R>(fn: (harness: Harness, arg: never) => Promise<R>, arg?: unknown): Promise<R> =>
  page.evaluate(
    ([src, a]) => {
      const f = new Function(`return (${src})`)() as (harness: unknown, arg: unknown) => Promise<unknown>;
      return f((globalThis as unknown as { harness: unknown }).harness, a);
    },
    [fn.toString(), arg] as const,
  ) as Promise<R>;

async function openPage(): Promise<void> {
  await page.waitForFunction(() => "harness" in globalThis, undefined, { timeout: 30_000 });
}

beforeAll(async () => {
  server = await startServer();
  browser = await chromium.launch({ headless: true });
  const context = await browser.newContext();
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

  it('exec("apk add curl jq sqlite") exits 0', async () => {
    const r = await h((x) => x.exec("apk add curl jq sqlite"));
    expect({ exitCode: r.exitCode, stderr: r.exitCode === 0 ? "" : r.stderr }).toEqual({ exitCode: 0, stderr: "" });
  });

  it("store set, shutdown, reload, boot again from the OPFS image cache, get", async () => {
    await h((x) => x.storeSet("flights", "k", { v: 1 }));
    expect(await h((x) => x.storeGet("flights", "k"))).toEqual({ v: 1 });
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
    console.log(`bootMs: first=${bootMs[0]} second=${bootMs[1]}`);
  });

  it("no console errors in the page or its workers", () => {
    expect(errors).toEqual([]);
  });
});
