import { builtinModules } from "node:module";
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

export default defineConfig([
  {
    ...shared,
    entry: {
      index: "src/index.ts",
      command: "src/core/command.ts",
      testing: "src/testing/index.ts",
      // Worker entry: the runtime starts it with `new Worker(new URL("./db.worker.js", import.meta.url))`,
      // so it must land next to the chunk that does (dist root) under exactly this name.
      "db.worker": "src/runtime/db/worker.ts",
    },
    platform: "neutral",
    clean: true,
    deps: {
      // node:module is a guarded dynamic import for the Node path in kernel/v86-driver.ts.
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
    plugins: [stubNodeBuiltins],
    // The bundle has no imports or exports left; `export {}` marks it as ESM for publint
    // (it would otherwise read rolldown's `typeof require` helper as CJS).
    outputOptions: { codeSplitting: false, footer: "export {};" },
  },
]);
