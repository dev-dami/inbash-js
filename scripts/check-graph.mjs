// Import-graph guard for the built `inbash` package (run `pnpm build` first).
//
// Fails when:
//  1. a worker (dist/v86.worker.js, dist/db.worker.js), or anything it imports
//     (static or dynamic), contains `new URL("./<that worker>.js"`: the worker would
//     spawn itself, and Next's bundlers loop (Turbopack hangs, webpack reports
//     circular chunks).
//  2. a worker imports anything but relative files: v86 / sqlite-wasm and v86's Node
//     probes must be pre-bundled into it, so app bundlers never see `node:*`.
//  3. dist/index.js's import graph (static and literal dynamic imports) references
//     `v86` or `@sqlite.org/sqlite-wasm`: those live only in the workers (Node reaches
//     them through opaqueImport, which bundlers do not follow).
//  4. any import cycle exists between dist files.
//  5. any value-import cycle exists between src/kernel files (`import type` is erased
//     and ignored).
//  6. dist/server.js (`@dev-dami/inbash/server`, imported by route handlers and edge functions)
//     reaches any bare import or any `new URL(` worker spawn: it must stay standalone.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const pkg = join(root, "packages/inbash");
const dist = join(pkg, "dist");
const WORKERS = ["v86.worker.js", "db.worker.js"];
for (const f of [...WORKERS, "index.js", "server.js"]) {
  if (!existsSync(join(dist, f))) {
    console.error(`check:graph: packages/inbash/dist/${f} is missing; run \`pnpm build\` first.`);
    process.exit(1);
  }
}

const failures = [];
// Static `import ... from "x"` / `export ... from "x"` (statement at line start), bare
// `import "x"`, dynamic `import("x")`. Strings and comments are not parsed; anchoring static
// forms to the line start keeps prose like `from "v2" storage` in bundled comments out.
const SPECIFIERS = /(?:^[ \t]*(?:import|export)\b[^;'"]*?\bfrom\s*|^[ \t]*import\s*|\bimport\s*\(\s*)(["'])([^"'\n]+)\1/gm;

function specifiers(code, { skipTypeOnly = false } = {}) {
  const out = [];
  for (const m of code.matchAll(SPECIFIERS)) {
    if (skipTypeOnly) {
      // Find the statement start to drop `import type ...` / `export type ...`.
      const start = Math.max(code.lastIndexOf("\nimport", m.index), code.lastIndexOf("\nexport", m.index));
      const inStatement = !code.slice(start, m.index).includes(";");
      if (inStatement && /^\n(?:import|export)\s+type\b/.test(code.slice(start, start + 20))) continue;
    }
    out.push(m[2]);
  }
  return out;
}

function graph(files, read, resolveSpec) {
  const edges = new Map();
  for (const f of files) edges.set(f, specifiers(read(f), { skipTypeOnly: true }).map((s) => resolveSpec(f, s)).filter((t) => t !== null));
  return edges;
}

function findCycles(edges, label) {
  const state = new Map(); // 1 visiting, 2 done
  const stack = [];
  const visit = (n) => {
    state.set(n, 1);
    stack.push(n);
    for (const t of edges.get(n) ?? []) {
      if (state.get(t) === 1) failures.push(`${label} cycle: ${[...stack.slice(stack.indexOf(t)), t].join(" -> ")}`);
      else if (!state.has(t)) visit(t);
    }
    stack.pop();
    state.set(n, 2);
  };
  for (const n of edges.keys()) if (!state.has(n)) visit(n);
}

const readDist = (f) => readFileSync(join(dist, f), "utf8");
/** Files reachable from `entry` through relative imports; `onBare(file, spec)` sees the rest. */
function reach(entry, onFile, onBare) {
  const seen = new Set();
  const queue = [entry];
  while (queue.length > 0) {
    const f = queue.shift();
    if (seen.has(f)) continue;
    seen.add(f);
    const code = readDist(f);
    onFile(f, code);
    for (const s of specifiers(code)) {
      if (s.startsWith(".")) queue.push(relative(dist, join(dist, dirname(f), s)));
      else onBare(f, s);
    }
  }
  return seen;
}

// 1 + 2: each worker's reachable set.
const reached = {};
for (const worker of WORKERS) {
  const selfSpawn = new RegExp(`new URL\\(\\s*["']\\./${worker.replaceAll(".", "\\.")}["']`);
  reached[worker] = reach(
    worker,
    (f, code) => {
      if (selfSpawn.test(code)) failures.push(`${worker} reaches ${f}, which contains new URL("./${worker}"): the worker spawns itself`);
    },
    (f, s) => failures.push(`${worker} reaches ${f}, which imports "${s}": its dependencies must be bundled into the worker`),
  );
}

// 7: bundlers fold `typeof window|document|process` and polyfill `process` when they compile
// the prebuilt workers as app code; the build rewrites the probes to `typeof globalThis.<x>`.
const BARE_PROBE = /\btypeof\s+(?:window|document|process)\b/;
for (const worker of WORKERS) {
  for (const f of reached[worker]) {
    const m = BARE_PROBE.exec(readDist(f));
    if (m) failures.push(`${f} (reached from ${worker}) contains a bare "${m[0]}": bundlers fold it; the build must rewrite it to typeof globalThis.<name>`);
  }
}

// 3: the main entry never references the worker-only packages.
const WORKER_ONLY = /^(?:v86|@sqlite\.org\/sqlite-wasm)(?:\/|$)/;
reached["index.js"] = reach(
  "index.js",
  () => {},
  (f, s) => {
    if (WORKER_ONLY.test(s)) failures.push(`index.js reaches ${f}, which imports "${s}": it belongs in a worker bundle (or behind opaqueImport for Node)`);
  },
);

// 6: the server entry is standalone: no packages, no workers, no runtime.
reached["server.js"] = reach(
  "server.js",
  (f, code) => {
    if (/new URL\(\s*["']\.\/[^"']+\.worker\.js["']/.test(code)) failures.push(`server.js reaches ${f}, which spawns a worker: @dev-dami/inbash/server must not pull in the runtime`);
  },
  (f, s) => failures.push(`server.js reaches ${f}, which imports "${s}": @dev-dami/inbash/server must have no dependencies`),
);

// 4: dist cycles.
const distFiles = readdirSync(dist).filter((f) => f.endsWith(".js"));
findCycles(
  graph(distFiles, readDist, (from, s) => (s.startsWith(".") ? relative(dist, join(dist, dirname(from), s)) : null)),
  "dist",
);

// 5: src/kernel value-import cycles.
const kernel = join(pkg, "src/kernel");
const kernelFiles = readdirSync(kernel).filter((f) => f.endsWith(".ts"));
findCycles(
  graph(
    kernelFiles,
    (f) => readFileSync(join(kernel, f), "utf8"),
    (_from, s) => (s.startsWith("./") && kernelFiles.includes(s.slice(2)) ? s.slice(2) : null),
  ),
  "src/kernel",
);

for (const [entry, files] of Object.entries(reached)) {
  console.log(`check:graph: ${entry} reaches ${[...files].join(", ")} (${readDist(entry).length} bytes entry)`);
}
if (failures.length > 0) {
  console.error(`check:graph FAILED:\n  ${[...new Set(failures)].join("\n  ")}`);
  process.exit(1);
}
console.log("check:graph OK: workers are self-contained, index.js has no v86/sqlite-wasm imports, server.js is standalone, no dist or src/kernel import cycles");
