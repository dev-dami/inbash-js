import { fileURLToPath } from "node:url";
import type { NextConfig } from "next";

const root = fileURLToPath(new URL("../..", import.meta.url));

// Flyaux consumes `inbash` and `@dev-dami/inbash-react` exactly as a published app would:
// their built `dist/` through the package exports, no aliases, no stubs, no loaders.
// - The runtime starts its workers with `new Worker(new URL("./v86.worker.js", import.meta.url))`,
//   which Turbopack detects and bundles. The package's own build makes those
//   worker bundles opaque to consumer bundlers, so no app-side rewrite is needed.
// - The machine's binary assets (v86.wasm, the Alpine image) are served from
//   public/inbash/, copied there by scripts/assets.mjs before dev/build.
const config: NextConfig = {
  reactStrictMode: true,
  turbopack: { root },
};

export default config;
