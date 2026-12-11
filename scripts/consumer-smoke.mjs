// Consumer smoke test for the built `inbash` package (run `pnpm build` first).
// Bundles `import { Inbash, sh } from "@dev-dami/inbash"` from dist the way a browser app
// would: rolldown, platform "browser", package resolved through its exports, no
// Node polyfills, aliases or externals. It fails on any unresolved import, any
// warning naming a Node built-in, or any `node:` import left in the output, and
// prints the bundle size.
//
// The worker entries (`inbash/v86.worker`, `inbash/db.worker`) are bundled too,
// also with no externals: v86's guarded Node probes are stubbed out at package
// build time (tsdown.config.ts), so anything unresolved fails.
import { createRequire } from "node:module";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { builtinModules } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const pkg = join(root, "packages/inbash");
if (!existsSync(join(pkg, "dist/index.js"))) {
  console.error("smoke:consumer: packages/inbash/dist is missing; run `pnpm build` first.");
  process.exit(1);
}

// rolldown is tsdown's dependency, not a root one: resolve it from tsdown.
const fromRoot = createRequire(join(root, "package.json"));
const fromTsdown = createRequire(fromRoot.resolve("tsdown/package.json"));
const { rolldown } = await import(pathToFileURL(fromTsdown.resolve("rolldown")).href);

// A throwaway app that depends on `@dev-dami/inbash` through node_modules (a symlink to the package).
const app = await mkdtemp(join(tmpdir(), "inbash-consumer-"));
await mkdir(join(app, "node_modules/@dev-dami"), { recursive: true });
await symlink(pkg, join(app, "node_modules/@dev-dami/inbash"), "dir");

const builtins = new Set(builtinModules.flatMap((m) => [m, `node:${m}`]));
const namesBuiltin = (text) => /node:[a-z_/]+/.test(text) || [...text.matchAll(/'([^']+)'|"([^"]+)"/g)].some((m) => builtins.has(m[1] ?? m[2]));
const NODE_IMPORT = /(?:\bimport\s*\(\s*|\bfrom\s*|\brequire\s*\(\s*)["'](?:node:[^"']+|(?:fs|crypto|perf_hooks|path|os|module|url)(?:\/[^"']*)?)["']/g;

const failures = [];
async function bundle(name, input, options = {}) {
  const logs = [];
  const build = await rolldown({
    input,
    cwd: app,
    platform: "browser",
    ...options,
    onLog: (level, log) => logs.push({ level, code: log.code, message: log.message }),
  });
  const { output } = await build.generate({ format: "esm", minify: true });
  await build.close();
  const code = output.map((o) => (o.type === "chunk" ? o.code : "")).join("\n");
  const bytes = output.reduce((n, o) => n + (o.type === "chunk" ? Buffer.byteLength(o.code) : 0), 0);
  for (const log of logs) {
    const bad = log.code === "UNRESOLVED_IMPORT" || namesBuiltin(log.message);
    if (bad) failures.push(`${name}: [${log.level}] ${log.code}: ${log.message.split("\n")[0]}`);
    else console.log(`${name}: note [${log.level}] ${log.code}: ${log.message.split("\n")[0]}`);
  }
  const entryChunk = output.find((o) => o.type === "chunk" && o.isEntry);
  return { code, bytes, chunks: output.filter((o) => o.type === "chunk").length, entryCode: entryChunk?.code ?? "" };
}

try {
  const entry = join(app, "app.js");
  await writeFile(entry, `import { Inbash, sh } from "@dev-dami/inbash";\nconsole.log(Inbash, sh\`echo \${"hi"}\`);\n`);
  const main = await bundle("@dev-dami/inbash", entry);
  const leaked = [...main.code.matchAll(NODE_IMPORT)].map((m) => m[0]);
  if (leaked.length > 0) failures.push(`inbash: node imports in the bundle: ${[...new Set(leaked)].join(", ")}`);
  // libv86.mjs is the only source of "perf_hooks": v86 belongs in the worker bundle only.
  if (main.code.includes("perf_hooks")) failures.push("inbash: v86 was bundled into the main-thread bundle");
  // sqlite-wasm lives only in db.worker.js (browsers) or behind opaqueImport (Node): never in the entry chunk.
  if (main.entryCode.includes("installOpfsSAHPoolVfs")) failures.push("inbash: sqlite-wasm was bundled into the main chunk");
  console.log(`inbash (Inbash, sh) browser bundle: ${main.bytes} bytes minified, ${main.chunks} chunk(s); main chunk ${Buffer.byteLength(main.entryCode)} bytes`);

  // Worker entries, with no externals: v86 and its Node probes are pre-bundled
  // (stubbed) into dist/v86.worker.js at package build time.
  for (const name of ["v86.worker", "db.worker"]) {
    // As an entry, the way `new Worker(new URL("./<name>.js", import.meta.url))` makes it one.
    const w = join(app, "node_modules/@dev-dami/inbash/dist", `${name}.js`);
    const r = await bundle(name, w);
    if (r.bytes < 1000) failures.push(`${name}: bundle is empty (${r.bytes} bytes)`);
    const wLeaked = [...r.code.matchAll(NODE_IMPORT)].map((m) => m[0]);
    if (wLeaked.length > 0) failures.push(`${name}: node imports in the bundle: ${[...new Set(wLeaked)].join(", ")}`);
    console.log(`inbash/${name} browser bundle: ${r.bytes} bytes minified, ${r.chunks} chunk(s)`);
  }
} finally {
  await rm(app, { recursive: true, force: true });
}

if (failures.length > 0) {
  console.error(`smoke:consumer FAILED:\n  ${failures.join("\n  ")}`);
  process.exit(1);
}
console.log("smoke:consumer ok: no unresolved imports, no Node built-in warnings, no node: imports");
