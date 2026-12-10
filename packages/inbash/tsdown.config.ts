import { readFileSync } from "node:fs";
import { builtinModules, createRequire } from "node:module";
import { defineConfig, type UserConfig } from "tsdown";

const shared = {
  format: "esm",
  target: "es2023",
  fixedExtension: false,
  dts: true,
  tsconfig: "tsconfig.json",
} satisfies UserConfig;

// Node built-ins, bare and `node:`-prefixed (v86's libv86.mjs probes node:crypto,
// node:fs/promises, crypto, fs and perf_hooks behind runtime guards).
const NODE_BUILTIN = new Set(builtinModules.flatMap((m) => [m, `node:${m}`]));
const STUB = "\0inbash-node-stub";

/**
 * Worker entry only: resolve every Node built-in to an empty module. libv86.mjs
 * reaches them only behind `process.versions.node` / `require` guards that never
 * hold in a browser worker, so the stubs are never called; app bundlers then see
 * no Node imports at all.
 */
const stubNodeBuiltins = {
  name: "inbash:stub-node-builtins",
  resolveId(id: string) {
    return NODE_BUILTIN.has(id) ? STUB : null;
  },
  load(id: string) {
    return id === STUB ? "export default {};\n" : null;
  },
};

/**
 * db worker only. sqlite-wasm's index.mjs also carries code paths we never run
 * (the "opfs" VFS async proxy and the Worker1 promiser) that spawn sibling files
 * with `new Worker(new URL("<file>", import.meta.url))`. App bundlers would try to
 * resolve those files next to db.worker.js (Turbopack: "Module not found"), so
 * hide them: `new globalThis.Worker(...)` and a page-relative base are opaque to
 * bundlers. `new URL("sqlite3.wasm", import.meta.url)` stays, so bundlers emit the
 * wasm (copied into dist/ by this plugin) as an asset next to the worker.
 */
const SQLITE_HIDE: readonly (readonly [string, string])[] = [
  ['new URL("sqlite3-opfs-async-proxy.js", import.meta.url)', 'new URL("sqlite3-opfs-async-proxy.js", globalThis.location.href)'],
  ['new URL("sqlite3-worker1.mjs", import.meta.url)', 'new URL("sqlite3-worker1.mjs", globalThis.location.href)'],
];
// `new Worker(` occurrences in sqlite-wasm's index.mjs (opfs async proxy, worker1 promiser).
const SQLITE_WORKER_COUNT = 2;
const NOTICE_BANNER = "/* Bundles third-party code; licences in THIRD_PARTY_NOTICES.md */";
const sqliteWasm = {
  name: "inbash:sqlite-wasm",
  transform(code: string, id: string) {
    if (!/[\\/]@sqlite\.org[\\/]sqlite-wasm[\\/]dist[\\/]index\.mjs$/.test(id)) return null;
    let out = code;
    for (const [from, to] of SQLITE_HIDE) {
      if (!out.includes(from)) throw new Error(`inbash:sqlite-wasm: "${from}" not found; re-check the sqlite-wasm upgrade`);
      out = out.replaceAll(from, to);
    }
    const workers = out.split("new Worker(").length - 1;
    if (workers !== SQLITE_WORKER_COUNT) throw new Error(`inbash:sqlite-wasm: expected ${SQLITE_WORKER_COUNT} "new Worker(" in index.mjs, found ${workers}; re-check the sqlite-wasm upgrade`);
    out = out.replaceAll("new Worker(", "new globalThis.Worker(");
    return { code: out, map: null };
  },
  generateBundle(this: { emitFile(file: { type: "asset"; fileName: string; source: Uint8Array }): string }) {
    const wasm = createRequire(import.meta.url).resolve("@sqlite.org/sqlite-wasm/sqlite3.wasm");
    this.emitFile({ type: "asset", fileName: "sqlite3.wasm", source: readFileSync(wasm) });
  },
};

/**
 * Both worker entries. App bundlers (Next 16 Turbopack, webpack) compile the prebuilt
 * workers as app code: they constant-fold `typeof window` / `typeof document` to
 * "object" and inject a `process` polyfill, so v86 takes its DOM/Node paths inside
 * the worker ("window is not defined"). `typeof globalThis.<name>` reads the worker's
 * real global, has the same meaning there, and is never folded. The build fails if a
 * bare probe survives (`pnpm check:graph` re-checks the emitted files).
 */
const opaqueProbes = {
  name: "inbash:opaque-env-probes",
  renderChunk(code: string) {
    const out = code.replace(/\btypeof\s+(window|document|process)\b/g, "typeof globalThis.$1");
    if (/\btypeof\s+(window|document|process)\b/.test(out)) throw new Error("inbash:opaque-env-probes: bare typeof probe survived");
    return { code: out, map: null };
  },
};

export default defineConfig([
  {
    ...shared,
    entry: {
      index: "src/index.ts",
      command: "src/core/command.ts",
      testing: "src/testing/index.ts",
      server: "src/server/index.ts",
    },
    platform: "neutral",
    clean: true,
    deps: {
      // node:module is a guarded dynamic import for the Node path in kernel/v86-driver.ts.
      // sqlite-wasm is reached only via opaqueImport (Node) and inside db.worker.js (browsers).
      neverBundle: ["v86", "@sqlite.org/sqlite-wasm", "croner", /^node:/],
    },
  },
  {
    ...shared,
    // `kernel/worker-driver.ts` starts it with `new Worker(new URL("./v86.worker.js", import.meta.url))`.
    // Built on its own as one self-contained file: v86 bundled in, Node built-ins stubbed,
    // no shared chunks with the main entries (so it can never import the chunk that spawns it).
    // `pnpm check:graph` enforces this.
    entry: { "v86.worker": "src/kernel/v86.worker.ts" },
    platform: "browser",
    // The first config cleans dist; this one only adds its file.
    clean: false,
    deps: { alwaysBundle: ["v86"], onlyBundle: ["v86"] },
    plugins: [stubNodeBuiltins, opaqueProbes],
    banner: NOTICE_BANNER,
    // The bundle has no imports or exports left; `export {}` marks it as ESM for publint
    // (it would otherwise read rolldown's `typeof require` helper as CJS).
    outputOptions: { codeSplitting: false, footer: "export {};" },
  },
  {
    ...shared,
    // `runtime/db/opfs.ts` starts it with `new Worker(new URL("./db.worker.js", import.meta.url))`.
    // Self-contained like v86.worker.js: sqlite-wasm bundled in, sqlite3.wasm emitted next to it.
    entry: { "db.worker": "src/runtime/db/worker.ts" },
    platform: "browser",
    clean: false,
    deps: { alwaysBundle: ["@sqlite.org/sqlite-wasm"], onlyBundle: ["@sqlite.org/sqlite-wasm"] },
    plugins: [sqliteWasm, opaqueProbes],
    banner: NOTICE_BANNER,
    outputOptions: { codeSplitting: false, footer: "export {};" },
  },
]);
