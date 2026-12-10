import { fileURLToPath } from "node:url";
import type { NextConfig } from "next";

const root = fileURLToPath(new URL("../..", import.meta.url));

// Flyaux consumes `inbash` and `@inbash/react` exactly as a published app would:
// their built `dist/` through the package exports, no aliases, no stubs.
// - The runtime starts its workers with `new Worker(new URL("./v86.worker.js", import.meta.url))`,
//   which Turbopack detects and bundles.
// - The machine's binary assets (v86.wasm, the Alpine image) are served from
//   public/inbash/, copied there by scripts/assets.mjs before dev/build.
const config: NextConfig = {
  reactStrictMode: true,
  turbopack: { root },
};

export default config;
