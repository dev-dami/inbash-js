#!/usr/bin/env node
// pnpm bench [--runs N] [--out DIR]: reproducible benchmarks, one markdown table + JSON.
// Reference hardware: GitHub-hosted `ubuntu-24.04` (.github/workflows/bench.yml). The
// host (nproc, CPU model, RAM) is recorded in the output so numbers stay comparable.
//
// Reuses the existing measurements instead of re-implementing them:
//   bridge        `pnpm perf:bridge` (packages/inbash/scripts/perf-bridge.mjs), stdout parsed
//   cold/restore  the browser harness (packages/inbash/test/browser) in headless Chromium; its
//                 snapshot test prints `[snapshot] bootMs: first=.. second=..; browser restoreMs=..`
//   fs, spawn     a Node probe (`--probe`, below): runtime.fs 1 MiB write/read on the built
//                 package, and agent vs app exec overhead (median of 20)
// Needs `pnpm -r build`, images/alpine/dist and Chromium (playwright-core install chromium).
// Writes bench-results.json and bench.md into --out (default: cwd). Heavy: run on an idle machine.
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { cpus, totalmem, platform, release } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const argv = process.argv.slice(2);
const arg = (name, dflt) => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : dflt;
};

const SPAWNS = 20;
const MiB = 1024 * 1024;

// ---------------------------------------------------------------- Node probe (child process)
if (argv.includes("--probe")) {
  const { Inbash } = await import(pathToFileURL(join(root, "packages/inbash/dist/index.js")).href);
  const median = (a) => [...a].sort((x, y) => x - y)[Math.floor((a.length - 1) / 2)];
  const scope = `bench-${process.pid}-${Date.now()}`;
  const rt = await Inbash.boot({ storage: "memory", scope, memory: 128 * MiB, image: { dir: join(root, "images/alpine/dist") } });
  try {
    const data = new Uint8Array(MiB).map((_, i) => (i * 31) & 0xff);
    await rt.fs.writeFile("/tmp/bench-warm", data, { mkdirp: true }); // JIT warm-up, as in perf:bridge
    await rt.fs.readFile("/tmp/bench-warm");
    let t = performance.now();
    await rt.fs.writeFile("/tmp/bench-1mib", data, { mkdirp: true });
    const writeMs = performance.now() - t;
    t = performance.now();
    const back = await rt.fs.readFile("/tmp/bench-1mib");
    const readMs = performance.now() - t;
    if (back.length !== MiB) throw new Error(`readFile returned ${back.length} bytes`);
    const timeExec = async (trust) => {
      const out = [];
      await rt.exec("true", { trust });
      await rt.exec("true", { trust });
      for (let i = 0; i < SPAWNS; i++) {
        const s = performance.now();
        await rt.exec("true", { trust });
        out.push(performance.now() - s);
      }
      return median(out);
    };
    const agentMs = await timeExec("agent");
    const appMs = await timeExec("app");
    process.stdout.write(`BENCH_PROBE ${JSON.stringify({ fs_write_1mib_ms: writeMs, fs_read_1mib_ms: readMs, spawn_agent_ms: agentMs, spawn_app_ms: appMs, spawn_agent_minus_app_ms: agentMs - appMs })}\n`);
  } finally {
    await rt.shutdown();
  }
  process.exit(0);
}

// ---------------------------------------------------------------- host
const nproc = spawnSync("nproc", { encoding: "utf8" }).stdout.trim() || String(cpus().length);
const host = {
  runner: process.env.BENCH_RUNNER ?? process.env.ImageOS ?? "local",
  image_version: process.env.ImageVersion ?? null,
  os: `${platform()} ${release()}`,
  nproc: Number(nproc),
  cpu: cpus()[0]?.model ?? "unknown",
  ram_mib: Math.round(totalmem() / MiB),
  node: process.version,
};

// ---------------------------------------------------------------- measurements
const runs = Number(arg("--runs", "5"));
if (!Number.isInteger(runs) || runs < 1) {
  console.error("bench: --runs must be a positive integer");
  process.exit(2);
}
const outDir = resolve(arg("--out", process.cwd()));

const sh = (cmd, args, opts = {}) => {
  console.error(`$ ${cmd} ${args.join(" ")}`);
  const r = spawnSync(cmd, args, { cwd: root, encoding: "utf8", maxBuffer: 64 * MiB, timeout: 20 * 60_000, ...opts });
  process.stderr.write((r.stderr ?? "").split("\n").slice(-15).join("\n"));
  return { out: (r.stdout ?? "") + (r.stderr ?? ""), status: r.status };
};

function bridge() {
  const { out } = sh("pnpm", ["perf:bridge"]);
  const key = { "1 MiB inbash store get": "bridge_store_get_1mib_ms", "300 KB inbash store set": "bridge_store_set_300kb_ms", "raw 1 MiB host->guest": "bridge_raw_host_to_guest_1mib_ms", "raw 1 MiB guest->host": "bridge_raw_guest_to_host_1mib_ms" };
  const res = {};
  for (const line of out.split("\n")) {
    const m = /^(.+?)\s{2,}(\d+(?:\.\d+)?)\s+<\s*\d+\s+(ok|FAIL)/.exec(line);
    if (!m) continue;
    const k = Object.entries(key).find(([p]) => m[1].startsWith(p));
    if (k) res[k[1]] = Number(m[2]);
  }
  return res;
}

function browser() {
  // Only the first boot and the snapshot restore: the other browser tests are not timed.
  const { out } = sh("pnpm", ["--filter", "@dev-dami/inbash", "exec", "vitest", "run", "--project", "browser", "-t", "first boot|store set, shutdown, reload"]);
  const m = /\[snapshot\] bootMs: first=(\d+) second=(\d+); browser restoreMs=(\d+(?:\.\d+)?)/.exec(out);
  if (!m) return {};
  return { browser_cold_boot_ms: Number(m[1]), browser_snapshot_restore_ms: Number(m[3]) };
}

function probe() {
  const { out } = sh("node", [fileURLToPath(import.meta.url), "--probe"]);
  const m = /^BENCH_PROBE (.+)$/m.exec(out);
  return m ? JSON.parse(m[1]) : {};
}

const sections = [["bridge", bridge], ["browser", browser], ["node probe", probe]];
const samples = {};
const errors = [];
for (let i = 1; i <= runs; i++) {
  for (const [name, fn] of sections) {
    console.error(`\n== run ${i}/${runs}: ${name}`);
    let r = {};
    try {
      r = fn();
    } catch (e) {
      errors.push(`run ${i} ${name}: ${e.message}`);
    }
    if (Object.keys(r).length === 0) errors.push(`run ${i} ${name}: no numbers`);
    for (const [k, v] of Object.entries(r)) (samples[k] ??= []).push(v);
  }
}

// ---------------------------------------------------------------- report
const sorted = (a) => [...a].sort((x, y) => x - y);
const median = (a) => {
  const s = sorted(a);
  const n = s.length;
  return n % 2 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2;
};
const p90 = (a) => sorted(a)[Math.ceil(0.9 * a.length) - 1]; // nearest rank
const round = (x) => Math.round(x * 10) / 10;

const labels = {
  browser_cold_boot_ms: "browser cold boot (headless Chromium)",
  browser_snapshot_restore_ms: "browser snapshot restore (headless Chromium)",
  bridge_store_get_1mib_ms: "bridge: 1 MiB `store get` (guest time)",
  bridge_store_set_300kb_ms: "bridge: 300 KB `store set` (guest time)",
  bridge_raw_host_to_guest_1mib_ms: "bridge: raw 1 MiB host to guest",
  bridge_raw_guest_to_host_1mib_ms: "bridge: raw 1 MiB guest to host",
  fs_write_1mib_ms: "`runtime.fs.writeFile` 1 MiB",
  fs_read_1mib_ms: "`runtime.fs.readFile` 1 MiB",
  spawn_agent_ms: `agent exec, median of ${SPAWNS}`,
  spawn_app_ms: `app exec, median of ${SPAWNS}`,
  spawn_agent_minus_app_ms: "agent minus app spawn overhead",
};
const results = {};
const rows = [];
for (const [k, label] of Object.entries(labels)) {
  const v = samples[k];
  if (!v?.length) {
    rows.push(`| ${label} | - | - | 0 |`);
    continue;
  }
  results[k] = { unit: "ms", median: round(median(v)), p90: round(p90(v)), n: v.length, samples: v.map(round) };
  rows.push(`| ${label} | ${round(median(v))} | ${round(p90(v))} | ${v.length} |`);
}

const md = [
  `## inbash benchmarks`,
  ``,
  `Host: ${host.runner} (nproc ${host.nproc}, ${host.cpu}, ${host.ram_mib} MiB RAM, ${host.os}, node ${host.node}). Runs: ${runs}.`,
  ``,
  `| measurement | median (ms) | p90 (ms) | n |`,
  `|---|---|---|---|`,
  ...rows,
  ...(errors.length ? [``, `Missing data:`, ...errors.map((e) => `- ${e}`)] : []),
  ``,
].join("\n");

mkdirSync(outDir, { recursive: true });
writeFileSync(join(outDir, "bench-results.json"), `${JSON.stringify({ host, runs, date: new Date().toISOString(), results, errors }, null, 2)}\n`);
writeFileSync(join(outDir, "bench.md"), md);
console.log(md);
process.exit(errors.length ? 1 : 0);
