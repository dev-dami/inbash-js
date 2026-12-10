import { defineConfig } from "tsdown";

export default defineConfig({
  entry: {
    index: "src/index.ts",
    command: "src/core/command.ts",
    testing: "src/testing/index.ts",
    // Worker entries: the runtime starts them with `new Worker(new URL("./<name>.js", import.meta.url))`,
    // so they must land next to the chunk that does (dist root) under exactly these names.
    "v86.worker": "src/kernel/v86.worker.ts",
    "db.worker": "src/runtime/db/worker.ts",
  },
  format: "esm",
  platform: "neutral",
  target: "es2023",
  fixedExtension: false,
  dts: true,
  clean: true,
  tsconfig: "tsconfig.json",
  deps: {
    // node:module is a guarded dynamic import for the Node path in kernel/driver.ts.
    neverBundle: ["v86", "@sqlite.org/sqlite-wasm", "croner", /^node:/],
  },
});
