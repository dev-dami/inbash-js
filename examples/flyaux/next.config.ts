import { fileURLToPath } from "node:url";
import type { NextConfig } from "next";

const root = fileURLToPath(new URL("../..", import.meta.url));

// Flyaux consumes `inbash` and `@inbash/react` exactly as a published app would:
// their built `dist/` through the package exports, no aliases, no stubs.
// - The runtime starts its workers with `new Worker(new URL("./v86.worker.js", import.meta.url))`,
//   which Turbopack detects and bundles.
// - The machine's binary assets (v86.wasm, the Alpine image) are served from
//   public/inbash/, copied there by scripts/assets.mjs before dev/build.
// - In this monorepo `inbash` resolves to packages/inbash/dist, not node_modules,
//   so Next compiles its worker files as app client code and folds
//   `typeof window` to "object". That strips v86's guard and the worker throws
//   "window is not defined" at load. scripts/worker-typeof-probes.cjs rewrites
//   such probes (window, document, process) to `typeof globalThis.<name>`.
const config: NextConfig = {
  reactStrictMode: true,
  turbopack: {
    root,
    rules: {
      "*.worker.js": [
        {
          condition: { path: /packages[\\/]inbash[\\/]dist[\\/]/ },
          loaders: [fileURLToPath(new URL("./scripts/worker-typeof-probes.cjs", import.meta.url))],
          as: "*.js",
        },
      ],
    },
  },
};

export default config;
