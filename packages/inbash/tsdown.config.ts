import { defineConfig } from "tsdown";

export default defineConfig({
  entry: {
    index: "src/index.ts",
    command: "src/core/command.ts",
    testing: "src/testing/index.ts",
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
