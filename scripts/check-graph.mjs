// Import-graph guard for the built `inbash` package (run `pnpm build` first).
//
// Fails when:
//  1. dist/v86.worker.js, or anything it imports (static or dynamic), contains
//     `new URL("./v86.worker.js"`: the worker would spawn itself, and Next's
//     bundlers loop (Turbopack hangs, webpack reports circular chunks).
//  2. dist/v86.worker.js imports anything but relative files: v86 and its Node
//     probes must be pre-bundled into it, so app bundlers never see `node:*`.
//  3. any import cycle exists between dist files.
//  4. any value-import cycle exists between src/kernel files (`import type` is erased
//     and ignored).
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const pkg = join(root, "packages/inbash");
const dist = join(pkg, "dist");
if (!existsSync(join(dist, "v86.worker.js"))) {
  console.error("check:graph: packages/inbash/dist/v86.worker.js is missing; run `pnpm build` first.");
  process.exit(1);
}

const failures = [];
const SELF_SPAWN = /new URL\(\s*["']\.\/v86\.worker\.js["']/;
// Static `import ... from "x"`, `export ... from "x"`, bare `import "x"`, dynamic `import("x")`.
// Strings and comments are not parsed: good enough for tsdown output and our own sources.
const SPECIFIERS = /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)(["'])([^"'\n]+)\1/g;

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

// 1 + 2: the worker's reachable set.
const readDist = (f) => readFileSync(join(dist, f), "utf8");
const seen = new Set();
const queue = ["v86.worker.js"];
while (queue.length > 0) {
  const f = queue.shift();
  if (seen.has(f)) continue;
  seen.add(f);
  const code = readDist(f);
  if (SELF_SPAWN.test(code)) failures.push(`v86.worker.js reaches ${f}, which contains new URL("./v86.worker.js"): the worker spawns itself`);
  for (const s of specifiers(code)) {
    if (!s.startsWith(".")) {
      failures.push(`v86.worker.js reaches ${f}, which imports "${s}": v86 and its Node probes must be bundled into the worker`);
      continue;
    }
    queue.push(relative(dist, join(dist, dirname(f), s)));
  }
}

// 3: dist cycles.
const distFiles = readdirSync(dist).filter((f) => f.endsWith(".js"));
findCycles(
  graph(distFiles, readDist, (from, s) => (s.startsWith(".") ? relative(dist, join(dist, dirname(from), s)) : null)),
  "dist",
);

// 4: src/kernel value-import cycles.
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

console.log(`check:graph: v86.worker.js reaches ${[...seen].join(", ")} (${readDist("v86.worker.js").length} bytes entry)`);
if (failures.length > 0) {
  console.error(`check:graph FAILED:\n  ${[...new Set(failures)].join("\n  ")}`);
  process.exit(1);
}
console.log("check:graph OK: worker is self-contained, no dist or src/kernel import cycles");
