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
    },
  },
};

export default config;
