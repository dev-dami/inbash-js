// One screenshot per invocation, against an already-running server.
//
//   node scripts/shots.mjs <width> <height> <light|dark> <state> <fullpage|viewport> <out.png> [query]
//
//   state: warm           boot the machine once (fills the persistent profile), no shot unless asked
//          results        results computed by search.sh in the guest (needs a query not cached in the last 300 s)
//          cachehit       the same query again: served from the store (run within 300 s of `results` for it)
//          store-scrolled results, with the device panel scrolled to its Store section
//   query: URL query, default from=LHR&to=JFK&date=2026-12-20&cur=GBP
//
// Env: FLYAUX_URL (default http://127.0.0.1:3000), SHOTS_PROFILE (persistent Chromium
// profile dir, so the machine snapshot and store survive between invocations),
// CHROMIUM (executable). Wrap each call in `timeout 120`; the script also gives up
// after SHOTS_BUDGET_MS (default 110 s). Prints one JSON line of layout checks.
import { createRequire } from "node:module";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { tmpdir } from "node:os";

const [w, h, theme, state, mode, out, query = "from=LHR&to=JFK&date=2026-12-20&cur=GBP"] = process.argv.slice(2);
if (!w || !h || !["light", "dark"].includes(theme) || !["warm", "results", "cachehit", "store-scrolled"].includes(state) || !["fullpage", "viewport"].includes(mode) || (!out && state !== "warm")) {
  console.error("usage: shots.mjs <width> <height> <light|dark> <warm|results|cachehit|store-scrolled> <fullpage|viewport> <out.png> [query]");
  process.exit(2);
}
const budget = Number(process.env.SHOTS_BUDGET_MS ?? 110_000);
const t0 = Date.now();
const left = () => Math.max(1_000, budget - (Date.now() - t0));
const require = createRequire(new URL("../../../packages/inbash/package.json", import.meta.url));
const { chromium } = require("playwright-core");

const width = Number(w);
const ctx = await chromium.launchPersistentContext(process.env.SHOTS_PROFILE ?? `${tmpdir()}/flyaux-shots-profile`, {
  ...(process.env.CHROMIUM ? { executablePath: process.env.CHROMIUM } : {}),
  viewport: { width, height: Number(h) },
  colorScheme: theme,
  deviceScaleFactor: width < 500 ? 2 : 1,
});
const kill = setTimeout(() => {
  console.error(`budget ${budget} ms spent`);
  process.exit(124);
}, budget + 5_000);

try {
  const page = ctx.pages()[0] ?? (await ctx.newPage());
  await page.goto(`${process.env.FLYAUX_URL ?? "http://127.0.0.1:3000"}/?${query}`, { waitUntil: "domcontentloaded", timeout: left() });
  await page.locator('section.device[data-phase="ready"]').waitFor({ timeout: left() });
  await page.locator('.results[data-source="guest"]').waitFor({ timeout: left() });
  await page.locator('section.device:not([data-via=""])').waitFor({ timeout: left() });
  await page.waitForFunction(() => document.querySelector(".results")?.getAttribute("aria-busy") !== "true", null, { timeout: left() });
  await page.waitForTimeout(900); // flap flip and ledger settle
  const via = await page.locator("section.device").getAttribute("data-via");
  if (state === "store-scrolled") {
    await page.evaluate(() => {
      const panel = document.querySelector("section.device");
      const store = [...panel.querySelectorAll("h3")].find((x) => x.textContent.startsWith("Store"));
      panel.scrollTop += store.getBoundingClientRect().top - panel.getBoundingClientRect().top - 8;
    });
    await page.waitForTimeout(200);
  }
  const checks = await page.evaluate(() => {
    const cut = (sel) =>
      [...document.querySelectorAll(sel)].filter((el) => el.offsetParent && el.scrollWidth > el.clientWidth + 1).map((el) => el.textContent.trim().slice(0, 40));
    const rect = (sel) => {
      const r = document.querySelector(sel)?.getBoundingClientRect();
      return r ? [Math.round(r.left), Math.round(r.top), Math.round(r.width), Math.round(r.height)] : null;
    };
    const wrapped = (sel) =>
      [...document.querySelectorAll(sel)].filter((el) => el.offsetParent && el.getClientRects().length > 1).map((el) => el.textContent.trim().slice(0, 40));
    const box = document.querySelector(".ledger-box");
    const rows = box ? [...box.querySelectorAll(".lrow")] : [];
    const boxTop = box?.getBoundingClientRect().top ?? 0;
    const edge = box ? boxTop + box.clientTop + box.clientHeight : 0;
    const straddle = rows.filter((r) => {
      const b = r.getBoundingClientRect();
      return b.top < edge - 0.5 && b.bottom > edge + 0.5;
    }).length;
    const panel = document.querySelector("section.device");
    const store = panel && [...panel.querySelectorAll("h3")].find((x) => x.textContent.startsWith("Store"));
    const sr = store?.getBoundingClientRect();
    return {
      overflowX: document.documentElement.scrollWidth - innerWidth,
      truncated: cut(".f-carrier .name, .opt-label, .pipe .p-text, .l-what, .l-type, .device-machine, .device-note, .f-seller, .fares-head span"),
      ledgerKeysCut: cut(".l-key").length,
      wrappedNames: wrapped(".f-carrier .name, .opt-label, .f-times"),
      ledger: box ? { scrollTop: box.scrollTop, scrollHeight: box.scrollHeight, top: Math.round(boxTop), height: box.clientHeight, rows: rows.length, rowsVisible: rows.filter((r) => r.getBoundingClientRect().bottom <= edge + 0.5).length, straddlingEdge: straddle } : null,
      appRows: [...document.querySelectorAll('.lrow[data-src="app"]')].map((r) => r.textContent.replace(/\s+/g, " ").trim()).slice(0, 3),
      panel: rect("section.device"),
      storeInView: sr ? sr.top >= 0 && sr.top < innerHeight - 40 : false,
      flaps: rect(".flaps"),
      results: rect(".results"),
      sortRight: rect(".sort"),
      firstPriceRight: rect(".fare .f-price"),
      machine: document.querySelector(".device-machine")?.textContent,
      chip: document.querySelector(".chip")?.textContent.trim(),
      pipeMs: [...document.querySelectorAll(".pipe .p-ms")].map((x) => x.textContent),
      computed: document.querySelector(".computed")?.textContent.replace(/\s+/g, " ").trim(),
    };
  });
  if (out) {
    mkdirSync(dirname(out), { recursive: true });
    await page.screenshot({ path: out, fullPage: mode === "fullpage" });
  }
  console.log(JSON.stringify({ out, w: width, h: Number(h), theme, state, via, ms: Date.now() - t0, ...checks }));
  if ((state === "results" || state === "store-scrolled") && via !== "guest") console.error(`warning: ${state} shot served from ${via}; use a query not run in the last 300 s`);
  if (state === "cachehit" && via !== "cache") console.error(`warning: cachehit shot ran via ${via}; run it within 300 s of a results shot for the same query`);
} catch (e) {
  // Say what the page was doing, so a timeout is diagnosable (VM boot vs. wait selector).
  const page = ctx.pages()[0];
  const state = await page?.evaluate(() => ({ phase: document.querySelector("section.device")?.getAttribute("data-phase"), via: document.querySelector("section.device")?.getAttribute("data-via"), source: document.querySelector(".results")?.getAttribute("data-source"), chip: document.querySelector(".device-strip")?.textContent?.slice(0, 120), err: document.querySelector(".device-err")?.textContent?.slice(0, 200) })).catch(() => null);
  console.error(`shot failed: ${String(e.message).split("\n")[0]}; page ${JSON.stringify(state)}`);
  process.exitCode = 1;
} finally {
  clearTimeout(kill);
  await ctx.close();
}
