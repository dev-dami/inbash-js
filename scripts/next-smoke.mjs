// Next consumer smoke (run `pnpm build` first): `next build` of test/consumer/next-app,
// a "use client" page importing `{ Inbash }` from "@dev-dami/inbash", with Turbopack (Next 16's
// default) and with webpack. Each build must exit 0 within 240 s and print no
// circular-chunk warning. Next 16.5.1 used to hang (Turbopack) or report "Circular
// dependency between chunks with runtime" (webpack) when v86.worker.js imported the
// chunk that spawns it; `pnpm check:graph` guards the cause, this guards the symptom.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const app = join(root, "test/consumer/next-app");
if (!existsSync(join(root, "packages/inbash/dist/index.js"))) {
  console.error("smoke:next: packages/inbash/dist is missing; run `pnpm build` first.");
  process.exit(1);
}
const nextBin = join(app, "node_modules/next/dist/bin/next");
if (!existsSync(nextBin)) {
  console.error("smoke:next: next is not installed in test/consumer/next-app; run `pnpm install`.");
  process.exit(1);
}

const TIMEOUT_MS = 240_000;
const BAD = /circular dependency|circular chunk|Module not found|Can't resolve|node:crypto|node:fs/i;
const failures = [];

const env = { ...process.env, NEXT_TELEMETRY_DISABLED: "1", CI: "1" };

/** Run phase: `next start` (bounded, own PID killed in finally) + Chromium loads the page; the
 * page spawns the compiled workers and must report READY with zero console/page errors. */
async function runCheck(label) {
  let chromium;
  try {
    ({ chromium } = createRequire(join(root, "packages/inbash/package.json"))("playwright-core"));
  } catch {
    console.log(`smoke:next ${label} run: SKIPPED (playwright-core not installed)`);
    return;
  }
  const exe = chromium.executablePath();
  if (!existsSync(exe)) {
    console.log(`smoke:next ${label} run: SKIPPED (Chromium missing at ${exe})`);
    return;
  }
  const port = await new Promise((res) => {
    const srv = createServer().listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => res(port));
    });
  });
  const server = spawn(process.execPath, [nextBin, "start", "-p", String(port), "-H", "127.0.0.1"], { cwd: app, env, stdio: ["ignore", "pipe", "pipe"] });
  console.log(`smoke:next ${label} run: next start pid ${server.pid} port ${port}`);
  let log = "";
  server.stdout.on("data", (d) => (log += d));
  server.stderr.on("data", (d) => (log += d));
  const deadline = setTimeout(() => server.kill("SIGKILL"), TIMEOUT_MS);
  let browser;
  try {
    const url = `http://127.0.0.1:${port}/`;
    for (let i = 0; ; i++) {
      if (server.exitCode !== null) throw new Error(`next start exited ${server.exitCode}: ${log.slice(-500)}`);
      if (await fetch(url).then((r) => r.ok, () => false)) break;
      if (i > 120) throw new Error("next start not ready in 60 s");
      await new Promise((r) => setTimeout(r, 500));
    }
    browser = await chromium.launch({ executablePath: exe });
    const page = await browser.newPage();
    const errors = [];
    // The app has no favicon; that 404 is not ours. Any other console error fails.
    page.on("console", (m) => m.type() === "error" && !m.location().url.endsWith("/favicon.ico") && errors.push(`console: ${m.text()} ${m.location().url}`));
    page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`));
    page.on("requestfailed", (r) => errors.push(`requestfailed: ${r.url()}`));
    await page.goto(url);
    await page.waitForFunction(() => !document.querySelector("#probe")?.textContent?.startsWith("probing"), null, { timeout: 60_000 });
    const probe = await page.textContent("#probe");
    console.log(`smoke:next ${label} run: ${probe}`);
    if (!probe?.startsWith("READY")) failures.push(`${label} run: ${probe}`);
    if (errors.length > 0) failures.push(`${label} run: ${errors.slice(0, 5).join(" | ")}`);
  } catch (e) {
    failures.push(`${label} run: ${e.message}`);
  } finally {
    clearTimeout(deadline);
    await browser?.close().catch(() => {});
    server.kill("SIGKILL");
  }
}

for (const [label, args] of [
  ["turbopack", ["build"]],
  ["webpack", ["build", "--webpack"]],
]) {
  rmSync(join(app, ".next"), { recursive: true, force: true });
  const started = Date.now();
  const r = spawnSync(process.execPath, [nextBin, ...args], {
    cwd: app,
    encoding: "utf8",
    timeout: TIMEOUT_MS,
    killSignal: "SIGKILL",
    env,
    maxBuffer: 64 * 1024 * 1024,
  });
  const secs = ((Date.now() - started) / 1000).toFixed(1);
  const out = `${r.stdout ?? ""}${r.stderr ?? ""}`;
  const bad = out.split("\n").filter((l) => BAD.test(l));
  if (r.error?.code === "ETIMEDOUT" || r.signal === "SIGKILL") failures.push(`${label}: next build did not finish within ${TIMEOUT_MS / 1000} s`);
  else if (r.status !== 0) failures.push(`${label}: next build exited ${r.status}`);
  if (bad.length > 0) failures.push(`${label}: ${bad.slice(0, 5).join(" | ")}`);
  console.log(`smoke:next ${label}: exit ${r.status ?? r.signal} in ${secs} s`);
  if (r.status !== 0 || bad.length > 0) console.log(out.split("\n").slice(-40).join("\n"));
  if (r.status === 0) await runCheck(label);
}
rmSync(join(app, ".next"), { recursive: true, force: true });

if (failures.length > 0) {
  console.error(`smoke:next FAILED:\n  ${failures.join("\n  ")}`);
  process.exit(1);
}
console.log("smoke:next ok: Turbopack and webpack builds finished, no circular chunks, workers run in Chromium");
