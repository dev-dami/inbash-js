import { defineConfig } from "vitest/config";

// Workspace packages resolve to their TypeScript source through `inbash-source`.
const conditions = ["inbash-source", "module", "browser", "development|production"];

export default defineConfig({
  resolve: { conditions },
  ssr: { resolve: { conditions: ["inbash-source", "module", "node", "development|production"] } },
  test: { environment: "jsdom", include: ["test/**/*.test.{ts,tsx}"], setupFiles: ["test/setup.ts"] },
});
