import { fileURLToPath } from "node:url";
import type { NextConfig } from "next";

const root = fileURLToPath(new URL("../..", import.meta.url));

// The workspace packages export `dist/` by default and their TypeScript source
// under the `inbash-source` condition. Turbopack has no custom conditions, so
// alias the two entry points to source: no package build step before `next build`.
const config: NextConfig = {
  reactStrictMode: true,
  turbopack: {
    root,
    resolveAlias: {
      inbash: "../../packages/inbash/src/index.ts",
      "@inbash/react": "../../packages/react/src/index.ts",
      // F0 never boots a machine; see lib/stubs/runtime-deps.ts. B2 removes these.
      v86: "./lib/stubs/runtime-deps.ts",
      "v86/build/v86.wasm": "./lib/stubs/runtime-deps.ts",
      "@sqlite.org/sqlite-wasm": "./lib/stubs/runtime-deps.ts",
    },
  },
};

export default config;
