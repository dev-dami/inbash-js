import { defineConfig } from "tsdown";

export default defineConfig({
  entry: { index: "src/index.ts" },
  format: "esm",
  platform: "neutral",
  target: "es2023",
  fixedExtension: false,
  dts: true,
  clean: true,
  tsconfig: "tsconfig.json",
  // The entry's "use client" is kept at the top of dist/index.js; the same
  // directive in the inner files is redundant once bundled, so skip the warning.
  checks: { moduleLevelDirective: false },
  deps: {
    neverBundle: ["react", "react/jsx-runtime", "@dev-dami/inbash", /^@dev-dami\/inbash\//],
  },
});
