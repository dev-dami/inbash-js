// End-to-end: Flyaux on the real Inbash runtime, in headless Chromium.
//   node e2e.test.mjs            build, start, test, stop
//   E2E_SKIP_BUILD=1 node e2e.test.mjs   reuse a .next build made with NEXT_PUBLIC_FLYAUX_E2E=1
//   E2E_SHOTS=<dir>              also write 1440/390 x light/dark full-page shots
//
// Flow: build + `next start` (bounded) -> wait for the machine (cold boot,
// <= 90 s) -> LOS->LHR renders from the guest-written store value -> the ledger
// shows exec, store.set and a guest-origin net.fetch -> a repeat search is
// served from the store with no new /api/search request -> reload restores the
// machine from its snapshot faster than the cold boot, with results restored.
// Any console error or page error fails the run.
import { spawn, spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";

const here = fileURLToPath(new URL(".", import.meta.url));
const require = createRequire(new URL("../../packages/inbash/package.json", import.meta.url));
const { chromium } = require("playwright-core");

const PORT = Number(process.env.E2E_PORT ?? 3417);
const BASE = `http://127.0.0.1:${PORT}`;
const COLD_MS = 90_000;
const SEARCH_MS = 120_000;

const log = (...a) => console.log("[e2e]", ...a);
const failures = [];
const check = (ok, what) => {
  log(ok ? "ok  " : "FAIL", what);
  if (!ok) failures.push(what);
};

// The test hook (window.__flyaux) is compiled in only for test builds; see lib/runtime.ts.
const env = { ...process.env, NEXT_PUBLIC_FLYAUX_E2E: "1" };

if (process.env.E2E_SKIP_BUILD !== "1") {
  log("build");
  const b = spawnSync("pnpm", ["build"], { cwd: here, stdio: "inherit", timeout: 240_000, env });
  if (b.status !== 0) throw new Error(`build failed (status ${b.status}, signal ${b.signal})`);
}

const next = fileURLToPath(new URL("node_modules/.bin/next", import.meta.url));
const server = spawn(next, ["start", "-p", String(PORT), "-H", "127.0.0.1"], { cwd: here, stdio: ["ignore", "pipe", "pipe"], detached: true, env });
log("server pid", server.pid);
let serverOut = "";
server.stdout.on("data", (d) => (serverOut += d));
server.stderr.on("data", (d) => (serverOut += d));
const stopServer = () => {
  try {
    process.kill(-server.pid, "SIGTERM");
  } catch {}
};
process.on("exit", stopServer);

async function waitForServer() {
  const until = Date.now() + 60_000;
  while (Date.now() < until) {
    try {
      if ((await fetch(`${BASE}/api/fx`)).ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`server did not start:\n${serverOut.slice(-2000)}`);
}

const browser = await chromium.launch(process.env.CHROMIUM ? { executablePath: process.env.CHROMIUM } : {});
try {
  await waitForServer();
  const headers = (await fetch(`${BASE}/api/search?from=LOS&to=LHR&date=2026-12-20`)).headers;
  check(headers.get("cache-control") === "no-store", `/api/search Cache-Control: ${headers.get("cache-control")}`);

  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await ctx.newPage();
  const errors = [];
  page.on("console", (m) => m.type() === "error" && errors.push(`console: ${m.text()}`));
  page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`));
  // Every /api/search request from the page or its workers (the guest's fetch goes through the host gateway).
  const searchHits = [];
  ctx.on("request", (r) => r.url().includes("/api/search") && searchHits.push(r.url()));

  const device = page.locator("section.device");
  const diag = async () => {
    const d = await device.evaluate((el) => ({ ...el.dataset, chip: el.querySelector(".chip")?.textContent, err: el.querySelector(".device-err")?.textContent, stack: el.querySelector(".device-err")?.title, start: el.querySelector(".device-machine")?.textContent })).catch((e) => String(e));
    console.error("[e2e] device:", JSON.stringify(d), "\n[e2e] errors:", errors.join("\n  ") || "none");
  };
  page.on("crash", () => console.error("[e2e] page crashed"));
  const ready = () => device.and(page.locator('[data-phase="ready"]')).waitFor({ timeout: COLD_MS }).catch(async (e) => (await diag(), Promise.reject(e)));
  const t0 = Date.now();
  await page.goto(`${BASE}/?from=LOS&to=LHR&date=2026-12-20&cur=GBP`, { waitUntil: "domcontentloaded" });
  check((await page.locator(".results").getAttribute("data-source")) === "fallback", "labelled fallback before ready");
  check(/the page/.test(await page.locator(".computed").innerText()), "results header names the page fallback");

  await ready();
  const coldMs = Number(await device.getAttribute("data-boot-ms"));
  log(`machine ready after ${Date.now() - t0} ms wall, data-boot-ms=${coldMs}`);
  check(coldMs > 0, `cold boot reports data-boot-ms (${coldMs})`);

  // First search: computed by the guest and written to the store.
  await page.locator('.results[data-source="guest"]').waitFor({ timeout: SEARCH_MS });
  // The store watch can paint the guest's rows before the exec call returns; wait for the run to finish.
  await page.locator('section.device:not([data-via=""])').waitFor({ timeout: SEARCH_MS });
  check((await device.getAttribute("data-via")) === "guest", "first LOS->LHR search ran search.sh in the guest");
  const rows = await page.locator(".fare").count();
  const tally = await page.locator(".tally").innerText();
  log(`rows=${rows} tally="${tally}"`);
  check(rows > 0 && /seller rows merged/.test(tally), "results render from the store value");
  check(await page.locator('[data-key="search:v2:LOS-LHR-2026-12-20:GBP"]').count() === 1, "store lists the search key with a size");
  for (const step of ["fetch", "dedup", "FX", "sort", "filter", "cache"]) {
    check((await page.locator(`.pipe [data-step="${step}"]`).getAttribute("data-tone")) === "done", `pipeline step ${step} done`);
  }
  check(await page.locator('.lrow[data-op="exec"]').count() > 0, "ledger shows exec");
  check(await page.locator('.lrow[data-op="store.set"]').count() > 0, "ledger shows store.set");
  const guestFetch = await page.locator('.lrow[data-op="net.fetch"][data-origin^="guest"]').count();
  check(guestFetch > 0, `ledger shows net.fetch with guest origin (${guestFetch})`);
  check(await page.locator(".verbs button").count() > 0, "controller verbs for the cron job");
  const firstHits = searchHits.filter((u) => u.includes("from=LOS&to=LHR")).length;
  check(firstHits >= 1, `first search hit /api/search (${firstHits})`);

  async function search(from, to) {
    const form = page.locator("form.search");
    await form.locator('input[name="from"]').fill(from);
    await form.locator('input[name="to"]').fill(to);
    await form.locator('button[type="submit"]').click();
    await page.waitForURL(new RegExp(`from=${from}&to=${to}`));
    await page.waitForFunction(
      ([f, t]) => {
        const s = document.querySelector(".results");
        const h = document.querySelector("#results-h")?.textContent ?? "";
        return s?.getAttribute("data-source") === "guest" && h.startsWith(`${f} to ${t}`) && s.getAttribute("aria-busy") !== "true";
      },
      [from, to],
      { timeout: SEARCH_MS },
    );
  }

  // A different route, then LOS->LHR again: the second LOS->LHR comes from the store.
  await page.evaluate(() => (window.__e2eSamePage = true));
  await search("LHR", "JFK");
  check(await page.evaluate(() => window.__e2eSamePage === true), "search is client-side (no page reload)");
  const before = searchHits.filter((u) => u.includes("from=LOS&to=LHR")).length;
  await search("LOS", "LHR");
  await page.waitForTimeout(500);
  const after = searchHits.filter((u) => u.includes("from=LOS&to=LHR")).length;
  check((await device.getAttribute("data-via")) === "cache", "repeat LOS->LHR served from the store");
  check(after === before, `repeat search made no new /api/search request (${before} -> ${after})`);
  const hitRow = page.locator('.lrow[data-src="app"][data-type="store.read"]', { hasText: "search:v2:LOS-LHR-2026-12-20:GBP" }).filter({ hasText: "hit" });
  check((await hitRow.count()) > 0, "cache hit appends an app store.read hit row to the ledger");

  // An old-shaped value (no schema version) under a current key is a miss: the page
  // re-runs search.sh and overwrites it instead of throwing while rendering.
  const OLD_KEY = "search:v2:LHR-CDG-2026-12-20:GBP";
  await page.evaluate((k) => window.__flyaux.store("flights").set(k, { sample: true, results: "old shape", count: 3 }, { ttl: 300 }), OLD_KEY);
  await search("LHR", "CDG");
  check((await device.getAttribute("data-via")) === "guest", "old-shaped stored value is a cache miss: search.sh re-ran");
  const reran = await page.evaluate((k) => window.__flyaux.store("flights").entry(k).then((e) => e?.value?.v), OLD_KEY);
  check(reran === 2 && (await page.locator(".fare").count()) > 0, `re-run overwrote it with a v2 result (v=${reran})`);

  // The cron job (`flight-search` -> sh /app/refresh.sh) re-runs recent searches with
  // the origin the page stored; each rewritten key must hold a valid v2 result.
  const refresh = await page.evaluate(async (k) => {
    const rt = window.__flyaux;
    const store = rt.store("flights");
    const before = (await store.entry(k))?.rev ?? 0;
    const recent = (await store.entry("recent"))?.value;
    const job = rt.cron.get("flight-search");
    const t = Date.now();
    await job.run();
    const end = Date.now() + 110_000;
    let row;
    while (Date.now() < end) {
      row = (await job.history(5)).find((r) => (r.started_at ?? 0) >= t - 1000 && r.status !== "running");
      if (row) break;
      await new Promise((r) => setTimeout(r, 500));
    }
    const e = await store.entry(k);
    return { before, rev: e?.rev, v: e?.value?.v, rows: Array.isArray(e?.value?.results) ? e.value.results.length : -1, ttl: e?.expiresAt !== null, status: row?.status, exit: row?.exit_code, recent: Array.isArray(recent) ? recent.length : -1 };
  }, "search:v2:LOS-LHR-2026-12-20:GBP");
  log("refresh", JSON.stringify(refresh));
  check(refresh.status === "succeeded" && refresh.exit === 0, `cron flight-search (refresh.sh) succeeded (${refresh.status}, exit ${refresh.exit})`);
  check(refresh.recent >= 3, `recent list holds the searches (${refresh.recent})`);
  check(refresh.rev > refresh.before && refresh.v === 2 && refresh.rows > 0 && refresh.ttl, `refresh rewrote LOS-LHR with a valid v2 result (rev ${refresh.before} -> ${refresh.rev}, ${refresh.rows} rows)`);

  // Reload: the machine restores from its snapshot and the store still holds the result.
  const rowsBefore = await page.locator(".fare").count();
  const t1 = Date.now();
  await page.reload({ waitUntil: "domcontentloaded" });
  await ready();
  await page.locator('.results[data-source="guest"]').waitFor({ timeout: SEARCH_MS });
  const restoreMs = Number(await device.getAttribute("data-restore-ms"));
  log(`after reload ready+results in ${Date.now() - t1} ms wall, data-restore-ms=${restoreMs}`);
  check(restoreMs > 0 && restoreMs < coldMs, `restore faster than cold (${restoreMs} ms < ${coldMs} ms)`);
  check((await page.locator(".fare").count()) === rowsBefore, `results restored (${rowsBefore} rows)`);
  check((await device.getAttribute("data-via")) === "cache", "restored results read from the store");

  check(errors.length === 0, `no console errors${errors.length ? `:\n  ${errors.join("\n  ")}` : ""}`);
  console.log(`COLD_MS=${coldMs} RESTORE_MS=${restoreMs}`);

  if (process.env.E2E_SHOTS) {
    // Same context, so the machine restores from its snapshot for every shot.
    const dir = process.env.E2E_SHOTS;
    mkdirSync(dir, { recursive: true });
    await page.close(); // one tab per persistent scope at a time
    for (const [w, h] of [[1440, 900], [390, 844]]) {
      for (const theme of ["light", "dark"]) {
        const p = await ctx.newPage();
        await p.setViewportSize({ width: w, height: h });
        await p.emulateMedia({ colorScheme: theme });
        await p.goto(`${BASE}/?from=LOS&to=LHR&date=2026-12-20&cur=GBP`, { waitUntil: "domcontentloaded" });
        await p.locator('.results[data-source="guest"]').waitFor({ timeout: SEARCH_MS });
        await p.waitForTimeout(900);
        const file = `${dir}/${w}-${theme}.png`;
        await p.screenshot({ path: file, fullPage: true });
        const overflow = await p.evaluate(() => document.documentElement.scrollWidth - innerWidth);
        log(file, overflow > 0 ? `horizontal overflow ${overflow}px` : "no overflow");
        await p.close();
      }
    }
  }
} finally {
  await browser.close();
  stopServer();
}

if (failures.length) {
  console.error(`[e2e] ${failures.length} failed:\n  ${failures.join("\n  ")}`);
  process.exit(1);
}
log("all passed");
