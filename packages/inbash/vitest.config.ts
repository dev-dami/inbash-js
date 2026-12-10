import { defineConfig } from "vitest/config";
import { fileURLToPath } from "node:url";

export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: "kernel",
          include: ["test/kernel/**/*.test.ts"],
          environment: "node",
          // Each file boots one real v86 machine (~10 s, ~0.5 GB RSS); keep files serial.
          fileParallelism: false,
          testTimeout: 120_000,
          hookTimeout: 180_000,
        },
      },
      {
        test: {
          name: "exec-real",
          include: ["test/exec/**/*.real.test.ts"],
          environment: "node",
          // One real v86 boot per file; serial.
          fileParallelism: false,
          testTimeout: 120_000,
          hookTimeout: 180_000,
        },
      },
      {
        test: {
          name: "e2e",
          include: ["test/e2e/**/*.test.ts"],
          environment: "node",
          // One real runtime boot per file; serial, tests in order.
          fileParallelism: false,
          sequence: { concurrent: false },
          testTimeout: 180_000,
          hookTimeout: 180_000,
          // The default image for Inbash.boot() in Node: the local build.sh output.
          env: { INBASH_IMAGE: fileURLToPath(new URL("../../images/alpine/dist", import.meta.url)) },
        },
      },
      {
        test: {
          // The built package (run `pnpm build` first) in headless Chromium via playwright-core.
          name: "browser",
          include: ["test/browser/**/*.test.ts"],
          environment: "node",
          fileParallelism: false,
          sequence: { concurrent: false },
          testTimeout: 240_000,
          hookTimeout: 240_000,
        },
      },
    ],
  },
});
