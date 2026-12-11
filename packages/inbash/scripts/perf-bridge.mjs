#!/usr/bin/env node
// pnpm perf:bridge: the BR bridge's real targets. Run on an idle machine: the kernel
// suite (test/kernel/bridge.test.ts) asserts only load-independent ratios and ~5x
// ceilings; this script runs that suite once, reads its BR_REPORT and fails unless
//   1 MiB `inbash store get` < 1 s, 300 KB `inbash store set` < 0.7 s, raw 1 MiB < 1 s
// (both directions). Needs images/alpine/dist (images/alpine/build.sh).
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const pkg = fileURLToPath(new URL("..", import.meta.url));
const dir = mkdtempSync(join(tmpdir(), "perf-bridge-"));
const file = join(dir, "report.json");
const run = spawnSync("npx", ["vitest", "run", "--project", "kernel", "test/kernel/bridge.test.ts"], {
  cwd: pkg,
  env: { ...process.env, BR_REPORT: file },
  stdio: ["ignore", "inherit", "inherit"],
});
let rep;
try {
  rep = JSON.parse(readFileSync(file, "utf8"));
} catch {
  console.error("perf:bridge: no report (the bridge suite failed before afterAll)");
  process.exit(1);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
const rows = [
  ["1 MiB inbash store get (guest time)", rep.storeGet1MiB?.guestMs, 1000],
  ["300 KB inbash store set (guest time)", rep.storeSet300KB?.guestMs, 700],
  ["raw 1 MiB host->guest (bulkWrite)", rep.raw1MiBHostToGuest?.writeMs, 1000],
  ["raw 1 MiB guest->host", rep.raw1MiBGuestToHostMs, 1000],
];
const pad = (s, n) => String(s).padEnd(n);
console.log(`\n${pad("path", 38)} ${pad("ms", 7)} ${pad("target", 8)} result`);
let fail = run.status !== 0;
for (const [name, ms, limit] of rows) {
  const ok = typeof ms === "number" && ms < limit;
  if (!ok) fail = true;
  console.log(`${pad(name, 38)} ${pad(ms ?? "-", 7)} ${pad(`< ${limit}`, 8)} ${ok ? "ok" : "FAIL"}`);
}
console.log(`ratio base T (raw guest->host, warm): ${rep.ratioBaseRawOutMs ?? "-"} ms; suite ${run.status === 0 ? "passed" : "FAILED"}`);
process.exit(fail ? 1 : 0);
