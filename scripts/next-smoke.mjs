// Next consumer smoke (run `pnpm build` first): `next build` of test/consumer/next-app,
// a "use client" page importing `{ Inbash }` from "inbash", with Turbopack (Next 16's
// default) and with webpack. Each build must exit 0 within 240 s and print no
// circular-chunk warning. Next 16.5.1 used to hang (Turbopack) or report "Circular
// dependency between chunks with runtime" (webpack) when v86.worker.js imported the
// chunk that spawns it; `pnpm check:graph` guards the cause, this guards the symptom.
import { spawnSync } from "node:child_process";
import { existsSync, rmSync } from "node:fs";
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
    env: { ...process.env, NEXT_TELEMETRY_DISABLED: "1", CI: "1" },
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
}
rmSync(join(app, ".next"), { recursive: true, force: true });

if (failures.length > 0) {
  console.error(`smoke:next FAILED:\n  ${failures.join("\n  ")}`);
  process.exit(1);
}
console.log("smoke:next ok: Turbopack and webpack builds finished, no circular chunks");
